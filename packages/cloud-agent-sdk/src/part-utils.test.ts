import type {
  FilePart,
  Part,
  PatchPart,
  ReasoningPart,
  StepFinishPart,
  TextPart,
  ToolPart,
} from './types';
import { cloudMessagePartSchema } from './cloud-conversation-schemas';
import {
  getStepFinishRoutedModel,
  getTaskToolSessionId,
  isSnapshotProgressPart,
  normalizeMissingPartText,
  normalizeMissingPatchFiles,
  normalizeToolPartState,
  partSettledAt,
  shouldEmitToolAttachment,
  stripPartContentIfFile,
} from './part-utils';

function stepFinishPart(overrides: Partial<StepFinishPart> = {}): StepFinishPart {
  return {
    id: 'p-finish',
    sessionID: 'ses-1',
    messageID: 'msg-1',
    type: 'step-finish',
    reason: 'stop',
    cost: 0.001,
    tokens: {
      input: 1,
      output: 2,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    },
    ...overrides,
  };
}

describe('getStepFinishRoutedModel', () => {
  it('returns the ref when a well-formed model is present', () => {
    const part = stepFinishPart({
      // The field is present on the wire / in the Zod contract but absent from
      // the generated type, so the test mirrors the runtime shape.
      ...({
        model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
      } as Partial<StepFinishPart>),
    });

    expect(getStepFinishRoutedModel(part)).toEqual({
      providerID: 'anthropic',
      modelID: 'claude-sonnet-4',
    });
  });

  it('returns undefined when the model field is absent', () => {
    expect(getStepFinishRoutedModel(stepFinishPart())).toBeUndefined();
  });

  it('returns undefined when the model field is null', () => {
    const part = stepFinishPart({
      ...({ model: null } as unknown as Partial<StepFinishPart>),
    });
    expect(getStepFinishRoutedModel(part)).toBeUndefined();
  });

  it('returns undefined when the model field is a primitive', () => {
    const part = stepFinishPart({
      ...({ model: 'anthropic/claude-sonnet-4' } as unknown as Partial<StepFinishPart>),
    });
    expect(getStepFinishRoutedModel(part)).toBeUndefined();
  });

  it('returns undefined when providerID is missing or empty', () => {
    const missing = stepFinishPart({
      ...({ model: { modelID: 'claude-sonnet-4' } } as Partial<StepFinishPart>),
    });
    const empty = stepFinishPart({
      ...({ model: { providerID: '', modelID: 'claude-sonnet-4' } } as Partial<StepFinishPart>),
    });
    const wrongType = stepFinishPart({
      ...({
        model: { providerID: 42, modelID: 'claude-sonnet-4' },
      } as unknown as Partial<StepFinishPart>),
    });

    expect(getStepFinishRoutedModel(missing)).toBeUndefined();
    expect(getStepFinishRoutedModel(empty)).toBeUndefined();
    expect(getStepFinishRoutedModel(wrongType)).toBeUndefined();
  });

  it('returns undefined when modelID is missing or empty', () => {
    const missing = stepFinishPart({
      ...({ model: { providerID: 'anthropic' } } as Partial<StepFinishPart>),
    });
    const empty = stepFinishPart({
      ...({ model: { providerID: 'anthropic', modelID: '' } } as Partial<StepFinishPart>),
    });
    const wrongType = stepFinishPart({
      ...({
        model: { providerID: 'anthropic', modelID: null },
      } as unknown as Partial<StepFinishPart>),
    });

    expect(getStepFinishRoutedModel(missing)).toBeUndefined();
    expect(getStepFinishRoutedModel(empty)).toBeUndefined();
    expect(getStepFinishRoutedModel(wrongType)).toBeUndefined();
  });
});

describe('normalizeMissingPartText', () => {
  it('returns the identical object when the text is already a string', () => {
    const textPart: TextPart = {
      id: 'p-text',
      sessionID: 'ses-1',
      messageID: 'msg-1',
      type: 'text',
      text: 'hello',
    };
    const reasoningPart: ReasoningPart = {
      id: 'p-reasoning',
      sessionID: 'ses-1',
      messageID: 'msg-1',
      type: 'reasoning',
      text: 'thinking',
      time: { start: 1, end: 2 },
    };

    // Identity is preserved so memoized stored messages keep their reference.
    expect(normalizeMissingPartText(textPart)).toBe(textPart);
    expect(normalizeMissingPartText(reasoningPart)).toBe(reasoningPart);
  });

  it('fills an empty string for a text part missing the text field', () => {
    const part = {
      id: 'p-text',
      sessionID: 'ses-1',
      messageID: 'msg-1',
      type: 'text',
    } as unknown as TextPart;

    const normalized = normalizeMissingPartText(part);
    expect(normalized).not.toBe(part);
    expect((normalized satisfies Part as TextPart).text).toBe('');
    expect(normalized.id).toBe('p-text');
  });

  it('fills an empty string for a reasoning part missing the text field', () => {
    const part = {
      id: 'p-reasoning',
      sessionID: 'ses-1',
      messageID: 'msg-1',
      type: 'reasoning',
      time: { start: 1, end: 2 },
    } as unknown as ReasoningPart;

    const normalized = normalizeMissingPartText(part);
    expect((normalized satisfies Part as ReasoningPart).text).toBe('');
  });

  it('fills an empty string for a part carrying null text', () => {
    const textPart = {
      id: 'p-text',
      sessionID: 'ses-1',
      messageID: 'msg-1',
      type: 'text',
      text: null,
    } as unknown as TextPart;
    const reasoningPart = {
      id: 'p-reasoning',
      sessionID: 'ses-1',
      messageID: 'msg-1',
      type: 'reasoning',
      text: null,
      time: { start: 1, end: 2 },
    } as unknown as ReasoningPart;

    expect((normalizeMissingPartText(textPart) satisfies Part as TextPart).text).toBe('');
    expect((normalizeMissingPartText(reasoningPart) satisfies Part as ReasoningPart).text).toBe('');
  });

  it('fills an empty string for a part carrying non-string text', () => {
    const textPart = {
      id: 'p-text',
      sessionID: 'ses-1',
      messageID: 'msg-1',
      type: 'text',
      text: 42,
    } as unknown as TextPart;

    expect((normalizeMissingPartText(textPart) satisfies Part as TextPart).text).toBe('');
  });

  it('leaves whitespace-only text untouched', () => {
    const part: TextPart = {
      id: 'p-text',
      sessionID: 'ses-1',
      messageID: 'msg-1',
      type: 'text',
      text: '   ',
    };

    expect(normalizeMissingPartText(part)).toBe(part);
  });

  it('passes non-text parts through unchanged', () => {
    const toolPart: ToolPart = {
      id: 'p-tool',
      sessionID: 'ses-1',
      messageID: 'msg-1',
      type: 'tool',
      callID: 'call-1',
      tool: 'read',
      state: {
        status: 'completed',
        input: { filePath: '/a.ts' },
        output: 'ok',
        title: 'read',
        metadata: {},
        time: { start: 1, end: 2 },
      },
    };
    const stepFinishPart: StepFinishPart = {
      id: 'p-finish',
      sessionID: 'ses-1',
      messageID: 'msg-1',
      type: 'step-finish',
      reason: 'stop',
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    };

    expect(normalizeMissingPartText(toolPart)).toBe(toolPart);
    expect(normalizeMissingPartText(stepFinishPart)).toBe(stepFinishPart);
  });
});

describe('partSettledAt', () => {
  function settledToolPart(status: 'completed' | 'error', time?: { start: number; end: number }) {
    return {
      id: 'p-tool',
      sessionID: 'ses-1',
      messageID: 'msg-1',
      type: 'tool',
      callID: 'call-1',
      tool: 'task',
      state: {
        status,
        input: {},
        raw: '',
        ...(status === 'completed'
          ? { output: 'ok', title: 'task', metadata: {} }
          : { error: 'boom' }),
        ...(time === undefined ? {} : { time }),
      },
    } as unknown as Part;
  }

  it('returns the settle time of a completed tool part', () => {
    expect(partSettledAt(settledToolPart('completed', { start: 1, end: 2 }))).toBe(2);
  });

  it('returns the settle time of an errored tool part', () => {
    expect(partSettledAt(settledToolPart('error', { start: 3, end: 4 }))).toBe(4);
  });

  // Ingest-frame compaction strips `state.time` down to `state.status`, so a
  // persisted terminal part can arrive with no settle time at all.
  it('returns undefined for a compacted terminal tool part with no time', () => {
    expect(partSettledAt(settledToolPart('completed'))).toBeUndefined();
    expect(partSettledAt(settledToolPart('error'))).toBeUndefined();
  });

  // The replay paths settle-order parts BEFORE the chat-processor seam, so a
  // part with no readable state must not throw here.
  it('returns undefined for a tool part with no state and for a null state', () => {
    const missing = {
      id: 'p-tool',
      sessionID: 'ses-1',
      messageID: 'msg-1',
      type: 'tool',
    } as unknown as Part;

    expect(partSettledAt(missing)).toBeUndefined();
    expect(partSettledAt({ ...missing, state: null } as unknown as Part)).toBeUndefined();
    expect(partSettledAt({ ...missing, state: [] } as unknown as Part)).toBeUndefined();
  });

  // A replay hands a stored page's rows to this seam with no event schema in
  // front of them, so a page can carry a null entry where a part belongs. The
  // per-event replay boundary reports that entry; this read must not throw
  // before the report can happen.
  it('returns undefined for a page entry that is not a part at all', () => {
    expect(partSettledAt(null as unknown as Part)).toBeUndefined();
    expect(partSettledAt(undefined as unknown as Part)).toBeUndefined();
    expect(partSettledAt('text' as unknown as Part)).toBeUndefined();
  });

  it('returns undefined when the settle time is not a number', () => {
    const part = settledToolPart('completed') as unknown as { state: { time: unknown } };
    part.state.time = { start: 1, end: 'later' };

    expect(partSettledAt(part as unknown as Part)).toBeUndefined();
  });

  it('returns undefined for a running tool part and for non-tool parts', () => {
    const running: Part = {
      id: 'p-tool',
      sessionID: 'ses-1',
      messageID: 'msg-1',
      type: 'tool',
      callID: 'call-1',
      tool: 'task',
      state: { status: 'running', input: {}, time: { start: 5 } },
    };
    const text: TextPart = {
      id: 'p-text',
      sessionID: 'ses-1',
      messageID: 'msg-1',
      type: 'text',
      text: 'hi',
    };
    expect(partSettledAt(running)).toBeUndefined();
    expect(partSettledAt(text)).toBeUndefined();
  });
});

describe('normalizeMissingPatchFiles', () => {
  function patchPart(overrides: Partial<PatchPart> = {}): PatchPart {
    return {
      id: 'p-patch',
      sessionID: 'ses-1',
      messageID: 'msg-1',
      type: 'patch',
      hash: 'abc',
      files: ['src/a.ts'],
      ...overrides,
    };
  }

  it('returns the identical object when files is already an array', () => {
    const part = patchPart();

    // Identity is preserved so memoized stored messages keep their reference.
    expect(normalizeMissingPatchFiles(part)).toBe(part);
  });

  it('fills an empty array for a patch part the wire sent without files', () => {
    const part = {
      id: 'p-patch',
      sessionID: 'ses-1',
      messageID: 'msg-1',
      type: 'patch',
      hash: 'abc',
    } as unknown as PatchPart;

    const normalized = normalizeMissingPatchFiles(part);
    expect(normalized).not.toBe(part);
    expect((normalized satisfies Part as PatchPart).files).toEqual([]);
    expect(normalized.id).toBe('p-patch');
  });

  it('fills an empty array for a files field that is not an array', () => {
    const part = { ...patchPart(), files: null } as unknown as PatchPart;

    expect((normalizeMissingPatchFiles(part) satisfies Part as PatchPart).files).toEqual([]);
  });

  it('passes non-patch parts through unchanged', () => {
    const textPart: TextPart = {
      id: 'p-text',
      sessionID: 'ses-1',
      messageID: 'msg-1',
      type: 'text',
      text: 'hello',
    };

    expect(normalizeMissingPatchFiles(textPart)).toBe(textPart);
  });
});

describe('normalizeToolPartState', () => {
  // The cast is the fixture: the wire really sends these shapes (the per-event
  // schema is `.passthrough()`, and a replay hands stored parts to the seam).
  function toolPart(state: unknown, extra: Record<string, unknown> = {}): Part {
    return {
      id: 'p-tool',
      sessionID: 'ses-1',
      messageID: 'msg-1',
      type: 'tool',
      callID: 'call-1',
      tool: 'bash',
      state,
      ...extra,
    } as unknown as Part;
  }

  it('drops a part with no state, a null state, or a non-object state', () => {
    const missing = { id: 'p-tool', sessionID: 'ses-1', messageID: 'msg-1', type: 'tool' };
    expect(normalizeToolPartState(missing as unknown as Part)).toBeNull();
    expect(normalizeToolPartState(toolPart(null))).toBeNull();
    expect(normalizeToolPartState(toolPart('running'))).toBeNull();
    expect(normalizeToolPartState(toolPart([]))).toBeNull();
  });

  it('drops a part whose status is not a non-empty string', () => {
    expect(normalizeToolPartState(toolPart({}))).toBeNull();
    expect(normalizeToolPartState(toolPart({ status: 42 }))).toBeNull();
    expect(normalizeToolPartState(toolPart({ status: '' }))).toBeNull();
  });

  it('returns the identical object when the state is usable', () => {
    const part = toolPart({ status: 'running', input: {}, time: { start: 1 } });

    // Identity is preserved so memoized stored messages keep their reference.
    expect(normalizeToolPartState(part)).toBe(part);
  });

  it('passes non-tool parts through unchanged', () => {
    const textPart: TextPart = {
      id: 'p-text',
      sessionID: 'ses-1',
      messageID: 'msg-1',
      type: 'text',
      text: 'hello',
    };

    expect(normalizeToolPartState(textPart)).toBe(textPart);
  });

  it('replaces non-array attachments from a completed state with an empty list', () => {
    expect(normalizeToolPartState(toolPart({ status: 'completed', attachments: {} }))).toEqual({
      id: 'p-tool',
      sessionID: 'ses-1',
      messageID: 'msg-1',
      type: 'tool',
      callID: 'call-1',
      tool: 'bash',
      state: { status: 'completed', metadata: {}, attachments: [] },
    });
  });

  it('repairs absent, null, or non-object metadata on a completed state', () => {
    for (const metadata of [undefined, null, 'nope', []]) {
      const state =
        metadata === undefined
          ? {
              status: 'completed',
              input: {},
              output: 'ok',
              title: 'bash',
              time: { start: 1, end: 2 },
            }
          : {
              status: 'completed',
              input: {},
              output: 'ok',
              title: 'bash',
              metadata,
              time: { start: 1, end: 2 },
            };
      const normalized = normalizeToolPartState(toolPart(state));
      const normalizedState = (normalized as ToolPart).state;
      if (normalizedState.status !== 'completed') {
        throw new Error('expected a completed state');
      }
      expect(normalizedState.metadata).toEqual({});
    }
  });

  it('preserves identity when completed metadata is already an object', () => {
    const part = toolPart({
      status: 'completed',
      input: {},
      output: 'ok',
      title: 'bash',
      metadata: { exitCode: 0 },
      time: { start: 1, end: 2 },
    });

    expect(normalizeToolPartState(part)).toBe(part);
  });

  it('does not add metadata to a non-completed state', () => {
    const part = toolPart({ status: 'running', input: {}, time: { start: 1 } });

    expect(normalizeToolPartState(part)).toBe(part);
  });

  it('keeps only the attachments a consumer can read', () => {
    const normalized = normalizeToolPartState(
      toolPart({
        status: 'completed',
        attachments: [
          { mime: 'image/png', url: 'data:image/png;base64,AAA' },
          null,
          'nope',
          { mime: 42, url: 'data:x' },
          { mime: 'image/png' },
          { mime: 'application/pdf', url: 'data:application/pdf;base64,QQ==' },
        ],
      })
    );

    expect(normalized).toMatchObject({
      state: {
        status: 'completed',
        attachments: [
          { mime: 'image/png', url: 'data:image/png;base64,AAA' },
          { mime: 'application/pdf', url: 'data:application/pdf;base64,QQ==' },
        ],
      },
    });
  });

  it('returns the identical object when every attachment is conforming', () => {
    const part = toolPart({
      status: 'completed',
      metadata: {},
      attachments: [{ mime: 'image/png', url: 'data:image/png;base64,AAA' }],
    });

    expect(normalizeToolPartState(part)).toBe(part);
  });

  it('repairs the same malformed shapes as schema preprocessing', () => {
    const liveNormalize = (part: unknown): Part => {
      const normalized = normalizeToolPartState(
        normalizeMissingPatchFiles(normalizeMissingPartText(part as Part))
      );
      if (normalized === null) throw new Error('unexpected dropped part');
      return normalized;
    };
    const malformed: unknown[] = [
      { id: 'prt_1', sessionID: 'ses_1', messageID: 'msg_1', type: 'text', text: null },
      {
        id: 'prt_2',
        sessionID: 'ses_1',
        messageID: 'msg_1',
        type: 'reasoning',
        text: 42,
        time: { start: 1, end: 2 },
      },
      {
        id: 'prt_3',
        sessionID: 'ses_1',
        messageID: 'msg_1',
        type: 'patch',
        hash: 'abc',
        files: null,
      },
      {
        id: 'prt_4',
        sessionID: 'ses_1',
        messageID: 'msg_1',
        type: 'tool',
        callID: 'call_1',
        tool: 'bash',
        state: {
          status: 'completed',
          input: {},
          output: 'ok',
          title: 'bash',
          metadata: null,
          time: { start: 1, end: 2 },
        },
      },
    ];

    for (const part of malformed) {
      expect(liveNormalize(part)).toEqual(cloudMessagePartSchema.parse(part));
    }
  });
});

describe('stripPartContentIfFile', () => {
  function filePart(overrides: Partial<FilePart> = {}): FilePart {
    return {
      id: 'p-file',
      sessionID: 'ses-1',
      messageID: 'msg-1',
      type: 'file',
      mime: 'text/plain',
      filename: 'readme.txt',
      url: 'data:text/plain;base64,aGVsbG8=',
      source: {
        type: 'file',
        path: '/readme.txt',
        text: { value: 'file content here', start: 0, end: 17 },
      },
      ...overrides,
    };
  }

  function completedToolWith(attachments: unknown): Part {
    return {
      id: 'p-tool',
      sessionID: 'ses-1',
      messageID: 'msg-1',
      type: 'tool',
      callID: 'call-1',
      tool: 'read',
      state: {
        status: 'completed',
        input: {},
        output: 'ok',
        title: 'read',
        metadata: {},
        time: { start: 1, end: 2 },
        attachments,
      },
    } as unknown as Part;
  }

  function attachmentsOf(part: Part): FilePart[] | undefined {
    const state = (part satisfies Part as ToolPart).state;
    if (state.status !== 'completed') return undefined;
    return state.attachments as FilePart[] | undefined;
  }

  it('blanks the url and the source text of a top-level file part', () => {
    const stripped = stripPartContentIfFile(filePart()) satisfies Part as FilePart;
    const source = stripped.source;
    if (!source || source.type !== 'file') throw new Error('expected a file source');

    expect(stripped.url).toBe('');
    expect(source.text.value).toBe('');
    expect(source.path).toBe('/readme.txt');
  });

  it('keeps every other field of a top-level file part, including synthetic', () => {
    const part = filePart({ synthetic: true });
    const stripped = stripPartContentIfFile(part) satisfies Part as FilePart;

    expect(stripped.id).toBe('p-file');
    expect(stripped.sessionID).toBe('ses-1');
    expect(stripped.messageID).toBe('msg-1');
    expect(stripped.mime).toBe('text/plain');
    expect(stripped.filename).toBe('readme.txt');
    expect(stripped.synthetic).toBe(true);
  });

  it('passes non-file non-tool parts through unchanged', () => {
    const text: TextPart = {
      id: 'p-text',
      sessionID: 'ses-1',
      messageID: 'msg-1',
      type: 'text',
      text: 'hi',
    };

    expect(stripPartContentIfFile(text)).toBe(text);
  });

  it('blanks the url and source text of each readable attachment', () => {
    const part = completedToolWith([
      {
        id: 'att-1',
        mime: 'image/png',
        filename: 'shot.png',
        url: 'data:image/png;base64,AAA',
        source: { type: 'file', path: '/shot.png', text: { value: 'bytes', start: 0, end: 5 } },
      },
    ]);

    const stored = attachmentsOf(stripPartContentIfFile(part))?.[0];
    if (!stored) throw new Error('expected one stored attachment');

    expect(stored.url).toBe('');
    expect(stored.source?.text.value).toBe('');
    expect(stored.filename).toBe('shot.png');
    expect(stored.id).toBe('att-1');
  });

  it('keeps extra attachment fields the seam does not read, including synthetic', () => {
    const attachment = {
      id: 'att-1',
      mime: 'image/png',
      url: 'data:image/png;base64,AAA',
      synthetic: true,
    };
    const stored = attachmentsOf(stripPartContentIfFile(completedToolWith([attachment])))?.[0];

    expect(stored).toEqual({ ...attachment, url: '' });
  });

  it('gives a malformed attachment source without text an empty text value', () => {
    const attachment = {
      mime: 'image/png',
      url: 'data:image/png;base64,AAA',
      source: { type: 'file', path: '/shot.png' },
    };
    const stored = attachmentsOf(stripPartContentIfFile(completedToolWith([attachment])))?.[0];
    if (!stored) throw new Error('expected one stored attachment');
    const source = stored.source;
    if (!source || source.type !== 'file') throw new Error('expected a file source');

    expect(source.text).toEqual({ value: '' });
    expect(source.path).toBe('/shot.png');
  });

  it('leaves an attachment without a source untouched apart from the url', () => {
    const attachment = { mime: 'image/png', url: 'data:image/png;base64,AAA' };
    const stored = attachmentsOf(stripPartContentIfFile(completedToolWith([attachment])))?.[0];
    if (!stored) throw new Error('expected one stored attachment');

    expect(stored.source).toBeUndefined();
    expect(stored.url).toBe('');
  });

  it('stores an empty list when no attachment is readable and keeps other tools unchanged', () => {
    const unreadable = completedToolWith([null, 'nope', { mime: 42, url: 'data:x' }]);
    expect(attachmentsOf(stripPartContentIfFile(unreadable))).toEqual([]);

    const running: Part = {
      id: 'p-tool',
      sessionID: 'ses-1',
      messageID: 'msg-1',
      type: 'tool',
      callID: 'call-1',
      tool: 'bash',
      state: { status: 'running', input: {}, time: { start: 1 } },
    };
    expect(stripPartContentIfFile(running)).toBe(running);
  });
});

describe('shouldEmitToolAttachment', () => {
  it('retains images from any tool', () => {
    expect(shouldEmitToolAttachment('read', 'image/png')).toBe(true);
    expect(shouldEmitToolAttachment('bash', 'image/jpeg')).toBe(true);
  });

  it('retains non-image attachments only from send_file', () => {
    expect(shouldEmitToolAttachment('send_file', 'application/pdf')).toBe(true);
    expect(shouldEmitToolAttachment('read', 'application/pdf')).toBe(false);
    expect(shouldEmitToolAttachment('bash', 'text/csv')).toBe(false);
  });
});

describe('isSnapshotProgressPart', () => {
  const textPart = (text: string, synthetic?: boolean): TextPart => ({
    id: 'p-text',
    sessionID: 'ses-1',
    messageID: 'msg-1',
    type: 'text',
    text,
    ...(synthetic === undefined ? {} : { synthetic }),
  });

  it('is true for a synthetic text part whose text includes Initializing snapshot', () => {
    expect(isSnapshotProgressPart(textPart('⠋ Initializing snapshot…', true))).toBe(true);
  });

  it('is false for non-synthetic text that mentions Initializing snapshot', () => {
    expect(isSnapshotProgressPart(textPart('Note: Initializing snapshot can take a while'))).toBe(
      false
    );
  });

  it('is false for a synthetic text part with other content', () => {
    expect(isSnapshotProgressPart(textPart('Hello from the agent', true))).toBe(false);
  });

  it('is false for non-text parts', () => {
    const part: ReasoningPart = {
      id: 'p-reasoning',
      sessionID: 'ses-1',
      messageID: 'msg-1',
      type: 'reasoning',
      text: 'Initializing snapshot',
      time: { start: 1, end: 2 },
    };
    expect(isSnapshotProgressPart(part)).toBe(false);
  });

  it('is false for synthetic non-text parts', () => {
    const part = {
      id: 'p-reasoning',
      sessionID: 'ses-1',
      messageID: 'msg-1',
      type: 'reasoning',
      text: 'Initializing snapshot',
      time: { start: 1, end: 2 },
      synthetic: true,
    } as ReasoningPart;
    expect(isSnapshotProgressPart(part)).toBe(false);
  });
});

describe('getTaskToolSessionId', () => {
  const currentId = 'ses_0123456789abABCDEFGHIJKLMN';
  const taskPart = (status: ToolPart['state']['status'], metadata?: unknown): ToolPart =>
    ({
      id: 'p-task',
      sessionID: 'ses-1',
      messageID: 'msg-1',
      type: 'tool',
      tool: 'task',
      callID: 'call-1',
      state: { status, input: {}, metadata },
    }) as unknown as ToolPart;

  it('returns the session id for running, completed, and error tasks', () => {
    for (const status of ['running', 'completed', 'error'] as const) {
      expect(getTaskToolSessionId(taskPart(status, { sessionId: currentId }))).toBe(currentId);
    }
  });

  it('accepts legacy short session ids', () => {
    expect(getTaskToolSessionId(taskPart('completed', { sessionId: 'ses-child' }))).toBe(
      'ses-child'
    );
  });

  it('returns undefined for non-task tools and pending tasks', () => {
    expect(getTaskToolSessionId(taskPart('pending', { sessionId: currentId }))).toBeUndefined();
    const readPart = { ...taskPart('completed', { sessionId: currentId }), tool: 'read' };
    expect(getTaskToolSessionId(readPart)).toBeUndefined();
  });

  it('returns undefined for missing or malformed metadata and invalid ids', () => {
    expect(getTaskToolSessionId(taskPart('running'))).toBeUndefined();
    expect(getTaskToolSessionId(taskPart('running', null))).toBeUndefined();
    expect(getTaskToolSessionId(taskPart('running', { sessionId: 42 }))).toBeUndefined();
    expect(getTaskToolSessionId(taskPart('error', { sessionId: 'bad/id' }))).toBeUndefined();
  });
});
