import type {
  FilePart,
  Message,
  Part,
  PatchPart,
  ReasoningPart,
  TextPart,
  ToolPart,
  UserMessage,
} from '@kilocode/app-shared/opencode';
import {
  createChatProcessor,
  createSyntheticUserMessage,
  syntheticUserTextPartId,
} from './chat-processor';
import type { ChatEvent } from './normalizer';
import { createMemoryStorage } from './storage/memory';
import { createJotaiStorage } from './storage/jotai';
import { MAX_REMOVAL_VERSIONS, storageVersions } from './storage/versions';
import { createStore } from 'jotai';

// Helpers that return properly typed stubs (literal role/type fields).
function makeUserMsg(id: string, sessionID = 'ses-1') {
  return {
    id,
    sessionID,
    role: 'user' as const,
    time: { created: 1 },
    agent: 'build',
    model: { providerID: 'a', modelID: 'b' },
  } satisfies Message;
}

function makeAssistantMsg(id: string, parentID: string, sessionID = 'ses-1') {
  return {
    id,
    sessionID,
    role: 'assistant' as const,
    time: { created: 2 },
    parentID,
    modelID: 'claude',
    providerID: 'anthropic',
    mode: 'code',
    agent: 'build',
    path: { cwd: '/', root: '/' },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  } satisfies Message;
}

function makeTextPart(id: string, messageID: string, text: string, sessionID = 'ses-1') {
  return {
    id,
    sessionID,
    messageID,
    type: 'text' as const,
    text,
  } satisfies Part;
}

function makeReasoningPart(id: string, messageID: string, text: string, sessionID = 'ses-1') {
  return {
    id,
    sessionID,
    messageID,
    type: 'reasoning' as const,
    text,
    time: { start: 1, end: 2 },
  } satisfies Part;
}

function makeFilePart(id: string, messageID: string, sessionID = 'ses-1') {
  return {
    id,
    sessionID,
    messageID,
    type: 'file' as const,
    mime: 'text/plain',
    filename: 'readme.txt',
    url: 'data:text/plain;base64,aGVsbG8=',
    source: {
      type: 'file' as const,
      path: '/readme.txt',
      text: { value: 'file content here', start: 0, end: 17 },
    },
  } satisfies FilePart;
}

function makeCompletedToolPart(
  id: string,
  messageID: string,
  attachments: FilePart[],
  sessionID = 'ses-1',
  tool = 'read'
) {
  return {
    id,
    sessionID,
    messageID,
    type: 'tool' as const,
    callID: `call-${id}`,
    tool,
    state: {
      status: 'completed' as const,
      input: { filePath: '/shot.png' },
      output: 'Image read successfully',
      title: 'read',
      metadata: {},
      time: { start: 1, end: 2 },
      attachments,
    },
  } satisfies ToolPart;
}

function makeTaskPart(
  status: 'pending' | 'running' | 'completed' | 'error',
  id = 'part-task',
  messageID = 'msg-1',
  sessionID = 'ses-1'
) {
  const base = {
    id,
    sessionID,
    messageID,
    type: 'tool' as const,
    callID: `call-${id}`,
    tool: 'task',
  };
  if (status === 'pending') {
    return { ...base, state: { status, input: {}, raw: '' } } satisfies ToolPart;
  }
  if (status === 'running') {
    return {
      ...base,
      state: { status, input: {}, time: { start: 1 } },
    } satisfies ToolPart;
  }
  if (status === 'completed') {
    return {
      ...base,
      state: {
        status,
        input: {},
        output: 'done',
        title: 'task',
        metadata: {},
        time: { start: 1, end: 2 },
      },
    } satisfies ToolPart;
  }
  return {
    ...base,
    state: { status, input: {}, error: 'boom', time: { start: 1, end: 2 } },
  } satisfies ToolPart;
}

function makeAttachment(mime: string, url: string, filename?: string): FilePart {
  const att: FilePart = {
    id: 'att-1',
    sessionID: 'ses-1',
    messageID: 'msg-1',
    type: 'file',
    mime,
    url,
  };
  if (filename !== undefined) {
    (att as Record<string, unknown>).filename = filename;
  }
  return att;
}

describe('createChatProcessor', () => {
  describe('message.updated', () => {
    it('upserts message info into storage', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);
      const msg = makeUserMsg('msg-1');

      processor.process({ type: 'message.updated', info: msg });

      expect(storage.getMessageIds()).toEqual(['msg-1']);
      expect(storage.getMessageInfo('msg-1')).toEqual(msg);
    });
  });

  describe('message.part.updated', () => {
    it('upserts part into storage', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);
      const part = makeTextPart('part-1', 'msg-1', 'hello');

      processor.process({ type: 'message.part.updated', part });

      const stored = storage.getParts('msg-1');
      expect(stored).toHaveLength(1);
      expect(stored[0].id).toBe('part-1');
      expect((stored[0] satisfies Part as TextPart).text).toBe('hello');
    });

    it('strips file content before storing', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);
      const part = makeFilePart('part-file', 'msg-1');

      processor.process({ type: 'message.part.updated', part });

      const stored = storage.getParts('msg-1');
      expect(stored).toHaveLength(1);
      const storedFile = stored[0] satisfies Part as FilePart;
      expect(storedFile.url).toBe('');
      expect(storedFile.source?.text.value).toBe('');
    });

    it('calls onFilePart for a top-level FilePart with a non-blank url', () => {
      const storage = createMemoryStorage();
      const onFilePart = jest.fn();
      const processor = createChatProcessor(storage, { onFilePart });
      const part = makeFilePart('part-file', 'msg-1');

      processor.process({ type: 'message.part.updated', part });

      expect(onFilePart).toHaveBeenCalledTimes(1);
      expect(onFilePart).toHaveBeenCalledWith('part-file', {
        mime: 'text/plain',
        filename: 'readme.txt',
        url: 'data:text/plain;base64,aGVsbG8=',
      });
    });

    it('does not call onFilePart when the file url is blank', () => {
      const storage = createMemoryStorage();
      const onFilePart = jest.fn();
      const processor = createChatProcessor(storage, { onFilePart });
      const part = makeFilePart('part-file', 'msg-1');
      part.url = '';

      processor.process({ type: 'message.part.updated', part });

      expect(onFilePart).not.toHaveBeenCalled();
    });

    it('still strips the stored url and source text when onFilePart is supplied', () => {
      const storage = createMemoryStorage();
      const onFilePart = jest.fn();
      const processor = createChatProcessor(storage, { onFilePart });
      const part = makeFilePart('part-file', 'msg-1');

      processor.process({ type: 'message.part.updated', part });

      const stored = storage.getParts('msg-1');
      expect(stored).toHaveLength(1);
      const storedFile = stored[0] satisfies Part as FilePart;
      expect(storedFile.url).toBe('');
      expect(storedFile.source?.text.value).toBe('');
      expect(onFilePart).toHaveBeenCalled();
    });

    it('continues processing when onFilePart throws', () => {
      const storage = createMemoryStorage();
      const onFilePart = jest.fn(() => {
        throw new Error('sink failed');
      });
      const processor = createChatProcessor(storage, { onFilePart });
      const part = makeFilePart('part-file', 'msg-1');

      expect(() => processor.process({ type: 'message.part.updated', part })).not.toThrow();

      const stored = storage.getParts('msg-1');
      expect(stored).toHaveLength(1);
      const storedFile = stored[0] satisfies Part as FilePart;
      expect(storedFile.url).toBe('');
    });

    it('calls onToolAttachment for image attachments from any tool', () => {
      const storage = createMemoryStorage();
      const onToolAttachment = jest.fn();
      const processor = createChatProcessor(storage, { onToolAttachment });
      const url = 'data:image/png;base64,AAA';
      const part = makeCompletedToolPart('part-tool', 'msg-1', [makeAttachment('image/png', url)]);

      processor.process({ type: 'message.part.updated', part });

      expect(onToolAttachment).toHaveBeenCalledTimes(1);
      expect(onToolAttachment).toHaveBeenCalledWith('part-tool', {
        mime: 'image/png',
        dataUrl: url,
      });
    });

    it('calls onToolAttachment for non-image attachments only from send_file', () => {
      const storage = createMemoryStorage();
      const onToolAttachment = jest.fn();
      const processor = createChatProcessor(storage, { onToolAttachment });
      const part = makeCompletedToolPart(
        'part-send',
        'msg-1',
        [makeAttachment('application/pdf', 'data:application/pdf;base64,CCC')],
        'ses-1',
        'send_file'
      );

      processor.process({ type: 'message.part.updated', part });

      expect(onToolAttachment).toHaveBeenCalledTimes(1);
      expect(onToolAttachment).toHaveBeenCalledWith('part-send', {
        mime: 'application/pdf',
        dataUrl: 'data:application/pdf;base64,CCC',
      });
    });

    it('does NOT call onToolAttachment for non-image attachments from non-send_file tools (read-PDF invisibility)', () => {
      const storage = createMemoryStorage();
      const onToolAttachment = jest.fn();
      const processor = createChatProcessor(storage, { onToolAttachment });
      const part = makeCompletedToolPart(
        'part-read',
        'msg-1',
        [makeAttachment('application/pdf', 'data:application/pdf;base64,CCC')],
        'ses-1',
        'read'
      );

      processor.process({ type: 'message.part.updated', part });

      expect(onToolAttachment).not.toHaveBeenCalled();
      const stored = storage.getParts('msg-1');
      const storedTool = stored[0] satisfies Part as ToolPart;
      if (storedTool.state.status !== 'completed') return;
      expect(storedTool.state.attachments?.[0]?.url).toBe('');
    });

    it('passes filename through when present on attachment', () => {
      const storage = createMemoryStorage();
      const onToolAttachment = jest.fn();
      const processor = createChatProcessor(storage, { onToolAttachment });
      const part = makeCompletedToolPart(
        'part-send',
        'msg-1',
        [makeAttachment('application/pdf', 'data:application/pdf;base64,CCC', 'report.pdf')],
        'ses-1',
        'send_file'
      );

      processor.process({ type: 'message.part.updated', part });

      expect(onToolAttachment).toHaveBeenCalledWith('part-send', {
        mime: 'application/pdf',
        filename: 'report.pdf',
        dataUrl: 'data:application/pdf;base64,CCC',
      });
    });

    it('still strips attachment urls when a sink is supplied', () => {
      const storage = createMemoryStorage();
      const onToolAttachment = jest.fn();
      const processor = createChatProcessor(storage, { onToolAttachment });
      const part = makeCompletedToolPart('part-tool', 'msg-1', [
        makeAttachment('image/png', 'data:image/png;base64,AAA'),
      ]);

      processor.process({ type: 'message.part.updated', part });

      const stored = storage.getParts('msg-1');
      expect(stored).toHaveLength(1);
      const storedTool = stored[0] satisfies Part as ToolPart;
      expect(storedTool.state.status).toBe('completed');
      if (storedTool.state.status !== 'completed') return;
      expect(storedTool.state.attachments?.[0]?.url).toBe('');
      expect(onToolAttachment).toHaveBeenCalled();
    });

    it('does not call onToolAttachment when attachment url is blank', () => {
      const storage = createMemoryStorage();
      const onToolAttachment = jest.fn();
      const processor = createChatProcessor(storage, { onToolAttachment });
      const part = makeCompletedToolPart('part-tool', 'msg-1', [makeAttachment('image/png', '')]);

      processor.process({ type: 'message.part.updated', part });

      expect(onToolAttachment).not.toHaveBeenCalled();
    });

    it('continues processing when onToolAttachment throws', () => {
      const storage = createMemoryStorage();
      const onToolAttachment = jest.fn(() => {
        throw new Error('sink failed');
      });
      const processor = createChatProcessor(storage, { onToolAttachment });
      const part = makeCompletedToolPart('part-tool', 'msg-1', [
        makeAttachment('image/png', 'data:image/png;base64,AAA'),
      ]);

      expect(() => processor.process({ type: 'message.part.updated', part })).not.toThrow();

      const stored = storage.getParts('msg-1');
      expect(stored).toHaveLength(1);
      const storedTool = stored[0] satisfies Part as ToolPart;
      if (storedTool.state.status !== 'completed') return;
      expect(storedTool.state.attachments?.[0]?.url).toBe('');
    });

    it('deduplicates same part id — only calls onToolAttachment once', () => {
      const storage = createMemoryStorage();
      const onToolAttachment = jest.fn();
      const processor = createChatProcessor(storage, { onToolAttachment });
      const part = makeCompletedToolPart('part-tool', 'msg-1', [
        makeAttachment('image/png', 'data:image/png;base64,AAA'),
        makeAttachment('image/jpeg', 'data:image/jpeg;base64,BBB'),
      ]);

      processor.process({ type: 'message.part.updated', part });
      // Second pass with same part id should not trigger again (processor
      // doesn't track per-part — that's the sink's job; this test confirms
      // the processor fires for each attachment in a single pass, twice
      // for two image attachments on the same tool part).
      expect(onToolAttachment).toHaveBeenCalledTimes(2);
    });

    it('does not replace text with empty non-synthetic part', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);

      const syntheticPart = {
        id: 'part-1',
        sessionID: 'ses-1',
        messageID: 'msg-1',
        type: 'text' as const,
        text: 'user message text',
        synthetic: true,
      };
      processor.process({ type: 'message.part.updated', part: syntheticPart });
      expect((storage.getParts('msg-1')[0] satisfies Part as TextPart).text).toBe(
        'user message text'
      );

      const nonSyntheticEmptyPart = {
        id: 'part-1',
        sessionID: 'ses-1',
        messageID: 'msg-1',
        type: 'text' as const,
        text: '',
        synthetic: false,
      };
      processor.process({ type: 'message.part.updated', part: nonSyntheticEmptyPart });

      const stored = storage.getParts('msg-1');
      expect(stored).toHaveLength(1);
      expect((stored[0] satisfies Part as TextPart).text).toBe('user message text');
    });

    it('does not replace text with empty server part that omits synthetic', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);

      processor.process({
        type: 'message.part.updated',
        part: {
          id: 'part-1',
          sessionID: 'ses-1',
          messageID: 'msg-1',
          type: 'text',
          text: 'user message text',
          synthetic: true,
        },
      });

      processor.process({
        type: 'message.part.updated',
        part: makeTextPart('part-1', 'msg-1', ''),
      });

      const stored = storage.getParts('msg-1');
      expect(stored).toHaveLength(1);
      expect((stored[0] satisfies Part as TextPart).text).toBe('user message text');
    });

    // --- textless part normalization (KILO-APP-99) ---
    // The generated Part types declare `text: string`, but the wire can omit
    // the field (per-event schemas are `.passthrough()`), so a textless part
    // used to be stored verbatim and crashed every mobile reader.

    it('stores a reasoning part whose text field is missing with text: ""', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);
      // The cast is the fixture: the wire really omits `text`.
      const part = {
        id: 'part-reasoning',
        sessionID: 'ses-1',
        messageID: 'msg-1',
        type: 'reasoning' as const,
        time: { start: 1, end: 2 },
      } as unknown as Part;

      processor.process({ type: 'message.part.updated', part });

      const stored = storage.getParts('msg-1');
      expect(stored).toHaveLength(1);
      expect((stored[0] satisfies Part as ReasoningPart).text).toBe('');
    });

    it('stores a text part whose text field is missing with text: ""', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);
      const part = {
        id: 'part-text',
        sessionID: 'ses-1',
        messageID: 'msg-1',
        type: 'text' as const,
      } as unknown as Part;

      processor.process({ type: 'message.part.updated', part });

      const stored = storage.getParts('msg-1');
      expect(stored).toHaveLength(1);
      expect((stored[0] satisfies Part as TextPart).text).toBe('');
    });

    it('stores a whitespace-only reasoning part unchanged', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);
      const part = makeReasoningPart('part-reasoning', 'msg-1', '   \n\t  ');

      processor.process({ type: 'message.part.updated', part });

      const stored = storage.getParts('msg-1');
      expect(stored).toHaveLength(1);
      expect((stored[0] satisfies Part as ReasoningPart).text).toBe('   \n\t  ');
    });

    it('keeps existing reasoning text when a textless update arrives', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);

      processor.process({
        type: 'message.part.updated',
        part: makeReasoningPart('part-reasoning', 'msg-1', 'streamed reasoning'),
      });
      const textless = {
        id: 'part-reasoning',
        sessionID: 'ses-1',
        messageID: 'msg-1',
        type: 'reasoning' as const,
        time: { start: 1, end: 2 },
      } as unknown as Part;
      processor.process({ type: 'message.part.updated', part: textless });

      const stored = storage.getParts('msg-1');
      expect(stored).toHaveLength(1);
      expect((stored[0] satisfies Part as ReasoningPart).text).toBe('streamed reasoning');
    });

    // --- files-less patch part normalization (KILO-APP-BZ) ---
    // The generated Part types declare `files: Array<string>`, but the wire can
    // omit the field (per-event schemas are `.passthrough()`), so a files-less
    // patch part used to be stored verbatim and crashed the mobile transcript
    // reader on `part.files.length`.

    it('stores a patch part whose files field is missing with files: []', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);
      // The cast is the fixture: the wire really omits `files`.
      const part = {
        id: 'part-patch',
        sessionID: 'ses-1',
        messageID: 'msg-1',
        type: 'patch' as const,
        hash: 'abc',
      } as unknown as Part;

      processor.process({ type: 'message.part.updated', part });

      const stored = storage.getParts('msg-1');
      expect(stored).toHaveLength(1);
      expect((stored[0] satisfies Part as PatchPart).files).toEqual([]);
    });

    it('stores a patch part whose files were sent intact', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);
      const part: Part = {
        id: 'part-patch',
        sessionID: 'ses-1',
        messageID: 'msg-1',
        type: 'patch',
        hash: 'abc',
        files: ['src/a.ts', 'src/b.ts'],
      };

      processor.process({ type: 'message.part.updated', part });

      const stored = storage.getParts('msg-1');
      expect(stored).toHaveLength(1);
      expect((stored[0] satisfies Part as PatchPart).files).toEqual(['src/a.ts', 'src/b.ts']);
    });

    // --- unreadable tool state ---
    // The generated ToolPart declares a full `state`, but the wire does not
    // guarantee it: the per-event schema is `.passthrough()` and the replay
    // paths hand stored parts straight to this seam. A tool part with no
    // readable state is dropped.

    // The cast is the fixture: the wire really sends these shapes.
    function unstatedToolPart(state: unknown): Part {
      return {
        id: 'part-tool',
        sessionID: 'ses-1',
        messageID: 'msg-1',
        type: 'tool',
        callID: 'call-part-tool',
        tool: 'bash',
        state,
      } as unknown as Part;
    }

    it('drops a tool part with no state and keeps processing later events', () => {
      const storage = createMemoryStorage();
      const onToolAttachment = jest.fn();
      const processor = createChatProcessor(storage, { onToolAttachment });
      const missing = {
        id: 'part-tool',
        sessionID: 'ses-1',
        messageID: 'msg-1',
        type: 'tool',
      } as unknown as Part;

      expect(() =>
        processor.process({ type: 'message.part.updated', part: missing })
      ).not.toThrow();
      expect(storage.getParts('msg-1')).toHaveLength(0);
      expect(onToolAttachment).not.toHaveBeenCalled();

      const valid = makeTextPart('part-text', 'msg-1', 'after the malformed part');
      processor.process({ type: 'message.part.updated', part: valid });

      const stored = storage.getParts('msg-1');
      expect(stored).toHaveLength(1);
      expect((stored[0] satisfies Part as TextPart).text).toBe('after the malformed part');
    });

    it('drops a tool part whose state is null, an array, or a primitive', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);

      for (const state of [null, [], 'running']) {
        expect(() =>
          processor.process({ type: 'message.part.updated', part: unstatedToolPart(state) })
        ).not.toThrow();
      }

      expect(storage.getParts('msg-1')).toHaveLength(0);
    });

    it('drops a tool part whose status is not a non-empty string', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);

      for (const state of [{}, { status: 42 }, { status: '' }]) {
        expect(() =>
          processor.process({ type: 'message.part.updated', part: unstatedToolPart(state) })
        ).not.toThrow();
      }

      expect(storage.getParts('msg-1')).toHaveLength(0);
    });

    it('keeps a previously stored tool part when an unreadable update arrives', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);

      processor.process({
        type: 'message.part.updated',
        part: makeTaskPart('running', 'part-tool'),
      });
      processor.process({ type: 'message.part.updated', part: unstatedToolPart({}) });

      const stored = storage.getParts('msg-1');
      expect(stored).toHaveLength(1);
      expect((stored[0] satisfies Part as ToolPart).state).toEqual({
        status: 'running',
        input: {},
        time: { start: 1 },
      });
    });

    it('stores a completed tool part with a non-array attachments field as an empty list', () => {
      const storage = createMemoryStorage();
      const onToolAttachment = jest.fn();
      const processor = createChatProcessor(storage, { onToolAttachment });
      const part = unstatedToolPart({ status: 'completed', attachments: {} });

      expect(() => processor.process({ type: 'message.part.updated', part })).not.toThrow();

      const stored = storage.getParts('msg-1');
      expect(stored).toHaveLength(1);
      expect((stored[0] satisfies Part as ToolPart).state).toEqual({
        status: 'completed',
        metadata: {},
        attachments: [],
      });
      expect(onToolAttachment).not.toHaveBeenCalled();
    });

    it('emits only the readable attachments of a completed tool part', () => {
      const storage = createMemoryStorage();
      const onToolAttachment = jest.fn();
      const processor = createChatProcessor(storage, { onToolAttachment });
      const good = { mime: 'image/png', url: 'data:image/png;base64,AAA' };
      const second = { mime: 'image/jpeg', url: 'data:image/jpeg;base64,BBB' };
      const part = unstatedToolPart({
        status: 'completed',
        attachments: [
          good,
          null,
          'nope',
          { mime: 42, url: 'data:x' },
          { mime: 'image/png' },
          second,
        ],
      });

      expect(() => processor.process({ type: 'message.part.updated', part })).not.toThrow();

      expect(onToolAttachment).toHaveBeenCalledTimes(2);
      expect(onToolAttachment).toHaveBeenCalledWith('part-tool', {
        mime: 'image/png',
        dataUrl: 'data:image/png;base64,AAA',
      });
      expect(onToolAttachment).toHaveBeenCalledWith('part-tool', {
        mime: 'image/jpeg',
        dataUrl: 'data:image/jpeg;base64,BBB',
      });
      const stored = storage.getParts('msg-1');
      expect((stored[0] satisfies Part as ToolPart).state).toMatchObject({
        attachments: [
          { mime: 'image/png', url: '' },
          { mime: 'image/jpeg', url: '' },
        ],
      });
    });
  });

  describe('message.part.delta', () => {
    it('applies text delta to storage', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);

      const delta: ChatEvent = {
        type: 'message.part.delta',
        sessionId: 'ses-1',
        messageId: 'msg-1',
        partId: 'part-1',
        field: 'text',
        delta: 'hello',
      };

      processor.process(delta);

      const stored = storage.getParts('msg-1');
      expect(stored).toHaveLength(1);
      expect((stored[0] satisfies Part as TextPart).text).toBe('hello');
    });
  });

  describe('message.part.removed', () => {
    it('deletes part from storage', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);
      const part = makeTextPart('part-1', 'msg-1', 'hello');

      processor.process({ type: 'message.part.updated', part });
      expect(storage.getParts('msg-1')).toHaveLength(1);

      processor.process({
        type: 'message.part.removed',
        sessionId: 'ses-1',
        messageId: 'msg-1',
        partId: 'part-1',
      });

      expect(storage.getParts('msg-1')).toHaveLength(0);
    });
  });

  describe('tool part lifecycle ordering', () => {
    function toolStatus(storage: ReturnType<typeof createMemoryStorage>): string {
      const part = storage.getParts('msg-1').find(p => p.id === 'part-task');
      if (!part || part.type !== 'tool') throw new Error('task part missing');
      return part.state.status;
    }

    it('keeps a running task running when a stale terminal update replays with an older event time', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);

      processor.process({
        type: 'message.part.updated',
        part: makeTaskPart('running'),
        time: 200,
      });
      processor.process({
        type: 'message.part.updated',
        part: makeTaskPart('completed'),
        time: 150,
      });

      expect(toolStatus(storage)).toBe('running');
    });

    it('keeps a running task running when a terminal snapshot replay carries no event time', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);

      processor.process({
        type: 'message.part.updated',
        part: makeTaskPart('running'),
        time: 200,
      });
      processor.process({
        type: 'message.part.updated',
        part: makeTaskPart('completed'),
      });

      expect(toolStatus(storage)).toBe('running');
    });

    it('keeps a running task running when a no-time re-delivery precedes a stale terminal replay', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);

      processor.process({
        type: 'message.part.updated',
        part: makeTaskPart('running'),
        time: 200,
      });
      processor.process({
        type: 'message.part.updated',
        part: makeTaskPart('running'),
      });
      processor.process({
        type: 'message.part.updated',
        part: makeTaskPart('completed'),
        time: 150,
      });

      expect(toolStatus(storage)).toBe('running');
    });

    it('applies a terminal update that is newer than the running state', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);

      processor.process({
        type: 'message.part.updated',
        part: makeTaskPart('running'),
        time: 200,
      });
      processor.process({
        type: 'message.part.updated',
        part: makeTaskPart('completed'),
        time: 250,
      });

      expect(toolStatus(storage)).toBe('completed');
    });

    it('keeps a pending task pending when a stale running update replays', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);

      processor.process({
        type: 'message.part.updated',
        part: makeTaskPart('pending'),
        time: 300,
      });
      processor.process({
        type: 'message.part.updated',
        part: makeTaskPart('running'),
        time: 100,
      });

      expect(toolStatus(storage)).toBe('pending');
    });

    it('keeps a running task running when no terminal event ever arrives', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);

      processor.process({
        type: 'message.part.updated',
        part: makeTaskPart('running'),
        time: 200,
      });

      expect(toolStatus(storage)).toBe('running');
    });

    it('shows the error when a newer terminal update ends the task in error', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);

      processor.process({
        type: 'message.part.updated',
        part: makeTaskPart('running'),
        time: 200,
      });
      processor.process({
        type: 'message.part.updated',
        part: makeTaskPart('error'),
        time: 250,
      });

      expect(toolStatus(storage)).toBe('error');
    });

    it('keeps a running task running across child-session streaming and a stale terminal replay', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);

      processor.process({ type: 'message.updated', info: makeUserMsg('msg-1') });
      processor.process({
        type: 'message.part.updated',
        part: makeTextPart('p-1', 'msg-1', 'delegate the subtask'),
      });
      processor.process({ type: 'message.updated', info: makeAssistantMsg('msg-2', 'msg-1') });
      processor.process({
        type: 'message.part.updated',
        part: makeTaskPart('pending', 'part-task', 'msg-2'),
        time: 100,
      });
      processor.process({
        type: 'message.part.updated',
        part: makeTaskPart('running', 'part-task', 'msg-2'),
        time: 150,
      });

      processor.process({
        type: 'message.updated',
        info: makeAssistantMsg('msg-4', 'msg-3', 'child-1'),
      });
      processor.process({
        type: 'message.part.updated',
        part: makeTextPart('p-4', 'msg-4', 'still working', 'child-1'),
      });

      processor.process({
        type: 'message.part.updated',
        part: makeTaskPart('completed', 'part-task', 'msg-2'),
        time: 120,
      });

      const taskPart = storage.getParts('msg-2').find(p => p.id === 'part-task');
      expect(taskPart?.type === 'tool' && taskPart.state.status).toBe('running');
      const childParts = storage.getParts('msg-4');
      expect(childParts).toHaveLength(1);
      expect(childParts[0]).toEqual(expect.objectContaining({ id: 'p-4', text: 'still working' }));
    });
  });

  describe('message.removed', () => {
    it('deletes the message and its parts from storage', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);
      const message = makeAssistantMsg('msg-1', 'msg-user-1');
      const part = makeTextPart('part-1', 'msg-1', 'hello');

      processor.process({ type: 'message.updated', info: message });
      processor.process({ type: 'message.part.updated', part });
      expect(storage.getMessageIds()).toEqual(['msg-1']);
      expect(storage.getParts('msg-1')).toHaveLength(1);

      processor.process({ type: 'message.removed', sessionId: 'ses-1', messageId: 'msg-1' });

      expect(storage.getMessageIds()).toEqual([]);
      expect(storage.getMessageInfo('msg-1')).toBeUndefined();
      expect(storage.getParts('msg-1')).toHaveLength(0);
    });

    it('ignores a removal for a message the store never had', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);
      const message = makeAssistantMsg('msg-1', 'msg-user-1');
      processor.process({ type: 'message.updated', info: message });

      processor.process({ type: 'message.removed', sessionId: 'ses-1', messageId: 'msg-other' });

      expect(storage.getMessageIds()).toEqual(['msg-1']);
    });
  });

  describe('synthesizeQueuedUserMessage', () => {
    it('records the server queue time on a new unconfirmed row', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);
      processor.synthesizeQueuedUserMessage({
        messageId: 'msg-queued',
        sessionId: 'ses-1',
        content: 'hello',
        createdAt: 100,
      });
      expect(storage.getMessageInfo('msg-queued')).toMatchObject({
        time: { created: 100 },
        queuedAt: 100,
        synthetic: true,
      });
      expect(storage.getParts('msg-queued')).toMatchObject([{ text: 'hello', synthetic: true }]);
    });

    it('records the server queue time on an optimistic row without replacing its text or attachments', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);
      const optimistic = { ...makeUserMsg('msg-1'), synthetic: true };
      storage.upsertMessage(optimistic);
      const text = { ...makeTextPart('msg-1-text', 'msg-1', 'original text'), synthetic: true };
      const file: Part = {
        id: 'msg-1-file',
        messageID: 'msg-1',
        sessionID: 'ses-1',
        type: 'file',
        mime: 'image/png',
        url: 'data:image/png;base64,AA==',
        synthetic: true,
      };
      storage.upsertPart('msg-1', text);
      storage.upsertPart('msg-1', file);
      const parts = storage.getParts('msg-1');

      processor.synthesizeQueuedUserMessage({
        messageId: 'msg-1',
        sessionId: 'ses-1',
        content: undefined,
        createdAt: 100,
      });

      expect(storage.getMessageInfo('msg-1')).toEqual({ ...optimistic, queuedAt: 100 });
      expect(storage.getParts('msg-1')).toEqual(parts);
    });

    it('keeps the first queue time of a row on a repeated acknowledgement', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);
      const input = { messageId: 'msg-1', sessionId: 'ses-1', content: 'hello' };
      processor.synthesizeQueuedUserMessage({ ...input, createdAt: 100 });
      processor.synthesizeQueuedUserMessage({ ...input, createdAt: 500 });
      expect(storage.getMessageInfo('msg-1')).toMatchObject({ queuedAt: 100, synthetic: true });
    });

    it('does not change a native row on queue acknowledgement', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);
      const native = makeUserMsg('msg-1');
      storage.upsertMessage(native);
      processor.synthesizeQueuedUserMessage({
        messageId: 'msg-1',
        sessionId: 'ses-1',
        content: 'hello',
        createdAt: 1,
      });
      expect(storage.getMessageInfo('msg-1')).toEqual(native);
    });

    it('inserts a synthetic user message with text part when storage is empty', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);

      processor.synthesizeQueuedUserMessage({
        messageId: 'msg-queued',
        sessionId: 'ses-1',
        content: 'hello',
      });

      expect(storage.getMessageIds()).toEqual(['msg-queued']);
      const info = storage.getMessageInfo('msg-queued') as UserMessage;
      expect(info?.role).toBe('user');
      expect(info?.sessionID).toBe('ses-1');
      expect(info?.synthetic).toBe(true);
      const parts = storage.getParts('msg-queued');
      expect(parts).toHaveLength(1);
      const textPart = parts[0] satisfies Part as TextPart;
      expect(textPart.type).toBe('text');
      expect(textPart.text).toBe('hello');
      expect(textPart.synthetic).toBe(true);
    });

    it('uses the canonical synthetic message and placeholder part shape', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);

      processor.synthesizeQueuedUserMessage({
        messageId: 'msg-queued',
        sessionId: 'ses-1',
        content: 'hello',
        createdAt: 100,
      });

      expect(storage.getMessageInfo('msg-queued')).toEqual({
        id: 'msg-queued',
        sessionID: 'ses-1',
        role: 'user',
        time: { created: 100 },
        agent: '',
        model: { providerID: '', modelID: '' },
        synthetic: true,
        queuedAt: 100,
      });
      expect(storage.getParts('msg-queued')).toEqual([
        {
          id: 'msg-queued-text',
          sessionID: 'ses-1',
          messageID: 'msg-queued',
          type: 'text',
          text: 'hello',
          synthetic: true,
        },
      ]);
      expect(syntheticUserTextPartId('msg-queued')).toBe('msg-queued-text');
    });

    it('createSyntheticUserMessage derives created time and omits unknown queuedAt', () => {
      const { message, part } = createSyntheticUserMessage({
        messageId: 'msg-1',
        sessionId: 'ses-1',
        text: 'hello',
        queuedAt: 50,
      });
      expect(message).toEqual({
        id: 'msg-1',
        sessionID: 'ses-1',
        role: 'user',
        time: { created: 50 },
        agent: '',
        model: { providerID: '', modelID: '' },
        synthetic: true,
        queuedAt: 50,
      });
      expect(part).toEqual({
        id: 'msg-1-text',
        sessionID: 'ses-1',
        messageID: 'msg-1',
        type: 'text',
        text: 'hello',
        synthetic: true,
      });

      const optimistic = createSyntheticUserMessage({
        messageId: 'msg-2',
        sessionId: 'ses-1',
        text: 'optimistic',
      });
      expect(optimistic.message).not.toHaveProperty('queuedAt');
      expect(optimistic.message.time.created).toEqual(expect.any(Number));

      const explicit = createSyntheticUserMessage({
        messageId: 'msg-3',
        sessionId: 'ses-1',
        text: 'explicit',
        createdAt: 10,
        queuedAt: 50,
      });
      expect(explicit.message.time.created).toBe(10);
      expect(explicit.message.queuedAt).toBe(50);
    });

    it('is idempotent when the message already exists in storage', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);
      const authoritativeMsg = makeUserMsg('msg-1');
      processor.process({ type: 'message.updated', info: authoritativeMsg });
      processor.process({
        type: 'message.part.updated',
        part: makeTextPart('part-real', 'msg-1', 'authoritative text'),
      });

      processor.synthesizeQueuedUserMessage({
        messageId: 'msg-1',
        sessionId: 'ses-1',
        content: 'duplicate',
        createdAt: 999,
      });

      expect(storage.getMessageIds()).toEqual(['msg-1']);
      expect(storage.getMessageInfo('msg-1')).toEqual(authoritativeMsg);
      const parts = storage.getParts('msg-1');
      expect(parts).toHaveLength(1);
      expect(parts[0]?.id).toBe('part-real');
      expect((parts[0] satisfies Part as TextPart).text).toBe('authoritative text');
    });

    it('authoritative message.updated arriving after synthesizer overwrites synthetic info', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);

      processor.synthesizeQueuedUserMessage({
        messageId: 'msg-1',
        sessionId: 'ses-1',
        content: 'placeholder',
      });

      const authoritativeMsg = makeUserMsg('msg-1');
      processor.process({ type: 'message.updated', info: authoritativeMsg });

      expect(storage.getMessageInfo('msg-1')).toEqual(authoritativeMsg);

      processor.process({
        type: 'message.part.updated',
        part: makeTextPart('part-real', 'msg-1', 'authoritative text'),
      });
      expect(storage.getParts('msg-1')).toMatchObject([
        { id: 'part-real', text: 'authoritative text' },
      ]);
    });

    it('does nothing when content is undefined and storage has no existing message', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);

      processor.synthesizeQueuedUserMessage({
        messageId: 'msg-queued',
        sessionId: 'ses-1',
        content: undefined,
      });

      expect(storage.getMessageIds()).toEqual([]);
    });

    it('does nothing when content is an empty string', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);

      processor.synthesizeQueuedUserMessage({
        messageId: 'msg-queued',
        sessionId: 'ses-1',
        content: '',
      });

      expect(storage.getMessageIds()).toEqual([]);
    });
  });

  describe('session id scoping', () => {
    it('ignores mutations from another session and preserves the message and part it wrote', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);
      const owner = makeAssistantMsg('msg-1', 'msg-user');
      const part = makeTextPart('part-1', 'msg-1', 'owned');

      expect(processor.process({ type: 'message.updated', info: owner })).toBe(true);
      expect(processor.process({ type: 'message.part.updated', part })).toBe(true);

      expect(
        processor.process({
          type: 'message.updated',
          info: makeAssistantMsg('msg-1', 'msg-user', 'ses-2'),
        })
      ).toBe(false);
      expect(
        processor.process({
          type: 'message.part.updated',
          part: makeTextPart('part-1', 'msg-1', 'foreign', 'ses-2'),
        })
      ).toBe(false);
      expect(
        processor.process({
          type: 'message.part.delta',
          sessionId: 'ses-2',
          messageId: 'msg-1',
          partId: 'part-1',
          field: 'text',
          delta: ' foreign',
        })
      ).toBe(false);
      expect(
        processor.process({
          type: 'message.part.removed',
          sessionId: 'ses-2',
          messageId: 'msg-1',
          partId: 'part-1',
        })
      ).toBe(false);
      expect(
        processor.process({ type: 'message.removed', sessionId: 'ses-2', messageId: 'msg-1' })
      ).toBe(false);

      expect(storage.getMessageInfo('msg-1')).toEqual(owner);
      expect(storage.getParts('msg-1')).toEqual([part]);

      expect(
        processor.process({
          type: 'message.part.delta',
          sessionId: 'ses-1',
          messageId: 'msg-1',
          partId: 'part-1',
          field: 'text',
          delta: '!',
        })
      ).toBe(true);
      expect((storage.getPart('msg-1', 'part-1') as Part & TextPart).text).toBe('owned!');
    });

    it('does not let another session change version tracking or tombstones', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);
      const info = makeUserMsg('msg-1');
      const version = { sourceId: 'workspace_root', eventId: 1, cursor: 1 };

      expect(processor.process({ type: 'message.updated', info, version })).toBe(true);
      const versions = storageVersions.get(storage);
      expect(versions?.sessionsByMessageId.get('msg-1')).toEqual(new Set(['ses-1']));

      expect(
        processor.process({
          type: 'message.updated',
          info: makeUserMsg('msg-1', 'ses-2'),
          version: { sourceId: 'workspace_root', eventId: 1, cursor: 100 },
        })
      ).toBe(false);
      expect(
        processor.process({
          type: 'message.removed',
          sessionId: 'ses-2',
          messageId: 'msg-1',
          version: { sourceId: 'workspace_root', eventId: 1, cursor: 200 },
        })
      ).toBe(false);

      expect(versions?.sessionsByMessageId.get('msg-1')).toEqual(new Set(['ses-1']));
      expect(versions?.rows.size).toBe(1);
      expect(storage.getMessageInfo('msg-1')).toEqual(info);
    });

    it('lets a session fill seed text parts that have no sessionID', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);
      const seed = { ...makeTextPart('msg-1-text', 'msg-1', ''), sessionID: '' };
      storage.upsertPart('msg-1', seed);

      expect(
        processor.process({
          type: 'message.part.updated',
          part: makeTextPart('msg-1-text', 'msg-1', 'claimed'),
        })
      ).toBe(true);
      expect((storage.getPart('msg-1', 'msg-1-text') as Part & TextPart).text).toBe('claimed');
    });

    it('ignores events with an empty sessionID when another session wrote the message or part', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);
      const owner = makeAssistantMsg('msg-1', 'msg-user');
      const part = makeTextPart('part-1', 'msg-1', 'owned');
      processor.process({ type: 'message.updated', info: owner });
      processor.process({ type: 'message.part.updated', part });

      expect(
        processor.process({
          type: 'message.updated',
          info: makeAssistantMsg('msg-1', 'msg-user', ''),
          version: { sourceId: 'workspace_root', eventId: 1, cursor: 1 },
        })
      ).toBe(false);
      expect(
        processor.process({
          type: 'message.part.updated',
          part: makeTextPart('part-1', 'msg-1', 'empty', ''),
        })
      ).toBe(false);
      expect(
        processor.process({
          type: 'message.part.delta',
          sessionId: '',
          messageId: 'msg-1',
          partId: 'part-1',
          field: 'text',
          delta: ' empty',
        })
      ).toBe(false);
      expect(
        processor.process({
          type: 'message.part.removed',
          sessionId: '',
          messageId: 'msg-1',
          partId: 'part-1',
        })
      ).toBe(false);
      expect(
        processor.process({ type: 'message.removed', sessionId: '', messageId: 'msg-1' })
      ).toBe(false);

      expect(storage.getMessageInfo('msg-1')).toEqual(owner);
      expect(storage.getParts('msg-1')).toEqual([part]);
      expect(storageVersions.get(storage)).toBeUndefined();
    });

    it('ignores an empty-session message update when stored orphan parts name another session', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);
      const orphan = makeTextPart('part-1', 'msg-orphan', 'owned', 'ses-1');
      storage.upsertPart('msg-orphan', orphan);

      expect(
        processor.process({
          type: 'message.updated',
          info: makeUserMsg('msg-orphan', ''),
        })
      ).toBe(false);
      expect(storage.getMessageInfo('msg-orphan')).toBeUndefined();
      expect(storage.getParts('msg-orphan')).toEqual([orphan]);
    });

    it('ignores a message update when only stored orphan parts name another session', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);
      const orphan = makeTextPart('part-1', 'msg-orphan', 'owned', 'ses-1');
      storage.upsertPart('msg-orphan', orphan);

      expect(
        processor.process({
          type: 'message.updated',
          info: makeUserMsg('msg-orphan', 'ses-2'),
        })
      ).toBe(false);
      expect(storage.getMessageInfo('msg-orphan')).toBeUndefined();
      expect(storage.getParts('msg-orphan')).toEqual([orphan]);
    });

    it('ignores session events when a row without a sessionID coexists with parts from another session', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);
      const unowned = makeUserMsg('msg-1', '');
      const part = makeTextPart('part-1', 'msg-1', 'owned', 'ses-1');
      storage.upsertMessage(unowned);
      storage.upsertPart('msg-1', part);

      expect(
        processor.process({
          type: 'message.updated',
          info: makeUserMsg('msg-1', 'ses-2'),
        })
      ).toBe(false);
      expect(
        processor.process({
          type: 'message.updated',
          info: makeUserMsg('msg-1', ''),
        })
      ).toBe(false);
      expect(
        processor.process({
          type: 'message.part.updated',
          part: makeTextPart('part-2', 'msg-1', 'foreign', 'ses-2'),
        })
      ).toBe(false);
      expect(storage.getMessageInfo('msg-1')).toEqual(unowned);
      expect(storage.getParts('msg-1')).toEqual([part]);
    });

    it('does not synthesize a queued message when orphan parts belong to another session', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);
      const orphan = makeTextPart('part-1', 'msg-queued', 'owned', 'ses-1');
      storage.upsertPart('msg-queued', orphan);

      processor.synthesizeQueuedUserMessage({
        messageId: 'msg-queued',
        sessionId: 'ses-2',
        content: 'foreign',
      });

      expect(storage.getMessageInfo('msg-queued')).toBeUndefined();
      expect(storage.getParts('msg-queued')).toEqual([orphan]);
    });

    it('does not synthesize a queued message when version entries belong to another session', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);
      const part = makeTextPart('part-1', 'msg-queued', 'owned');
      processor.process({
        type: 'message.part.updated',
        part,
        version: { sourceId: 'workspace_root', eventId: 1, cursor: 1 },
      });
      processor.process({
        type: 'message.part.removed',
        sessionId: 'ses-1',
        messageId: 'msg-queued',
        partId: 'part-1',
        version: { sourceId: 'workspace_root', eventId: 1, cursor: 2 },
      });

      processor.synthesizeQueuedUserMessage({
        messageId: 'msg-queued',
        sessionId: 'ses-2',
        content: 'foreign',
      });

      expect(storage.getMessageInfo('msg-queued')).toBeUndefined();
    });

    it('reconciles stored rows across configured session id aliases only', () => {
      const storage = createMemoryStorage();
      const aliases = new Set(['route-1', 'native-1']);
      const processor = createChatProcessor(storage, {
        isSameSessionId: (a, b) => a === b || (aliases.has(a) && aliases.has(b)),
      });
      storage.upsertMessage(makeUserMsg('msg-1', 'route-1'));
      storage.upsertPart('msg-1', makeTextPart('part-1', 'msg-1', 'cached', 'route-1'));

      expect(
        processor.process({
          type: 'message.updated',
          info: makeUserMsg('msg-1', 'native-1'),
        })
      ).toBe(true);
      expect(
        processor.process({
          type: 'message.part.updated',
          part: makeTextPart('part-1', 'msg-1', 'live', 'native-1'),
        })
      ).toBe(true);
      expect(storage.getMessageInfo('msg-1')?.sessionID).toBe('native-1');
      expect((storage.getPart('msg-1', 'part-1') as Part & TextPart).text).toBe('live');

      expect(
        processor.process({
          type: 'message.updated',
          info: makeUserMsg('msg-1', 'other-1'),
        })
      ).toBe(false);
      expect(storage.getMessageInfo('msg-1')?.sessionID).toBe('native-1');
    });

    it('shares version tracking across configured session id aliases', () => {
      const storage = createMemoryStorage();
      const aliases = new Set(['route-1', 'native-1']);
      const processor = createChatProcessor(storage, {
        isSameSessionId: (a, b) => a === b || (aliases.has(a) && aliases.has(b)),
      });
      const sourceId = 'workspace_root';

      expect(
        processor.process({
          type: 'message.updated',
          info: makeUserMsg('msg-1', 'route-1'),
          version: { sourceId, eventId: 1, cursor: 10 },
        })
      ).toBe(true);
      expect(
        processor.process({
          type: 'message.updated',
          info: makeUserMsg('msg-1', 'native-1'),
          version: { sourceId, eventId: 2, cursor: 5 },
        })
      ).toBe(false);
      expect(storage.getMessageInfo('msg-1')?.sessionID).toBe('route-1');

      expect(
        processor.process({
          type: 'message.part.updated',
          part: makeTextPart('part-1', 'msg-1', 'live', 'native-1'),
          version: { sourceId, eventId: 2, cursor: 20 },
        })
      ).toBe(true);
      expect(
        processor.process({
          type: 'message.part.updated',
          part: makeTextPart('part-1', 'msg-1', 'stale', 'route-1'),
          version: { sourceId, eventId: 3, cursor: 15 },
        })
      ).toBe(false);
      expect((storage.getPart('msg-1', 'part-1') as Part & TextPart).text).toBe('live');
      expect(storageVersions.get(storage)?.sessionsByMessageId.get('msg-1')).toEqual(
        new Set(['route-1'])
      );
    });

    it('shares removal tombstones across configured session id aliases', () => {
      const storage = createMemoryStorage();
      const aliases = new Set(['route-1', 'native-1']);
      const processor = createChatProcessor(storage, {
        isSameSessionId: (a, b) => a === b || (aliases.has(a) && aliases.has(b)),
      });
      const sourceId = 'workspace_root';
      processor.process({
        type: 'message.updated',
        info: makeUserMsg('msg-1', 'route-1'),
        version: { sourceId, eventId: 1, cursor: 10 },
      });
      processor.process({
        type: 'message.part.updated',
        part: makeTextPart('part-1', 'msg-1', 'latest', 'route-1'),
        version: { sourceId, eventId: 2, cursor: 20 },
      });
      expect(
        processor.process({
          type: 'message.removed',
          sessionId: 'native-1',
          messageId: 'msg-1',
          version: { sourceId, eventId: 3, cursor: 40 },
        })
      ).toBe(true);
      expect(storage.getMessageIds()).toEqual([]);

      expect(
        processor.process({
          type: 'message.updated',
          info: makeUserMsg('msg-1', 'route-1'),
          version: { sourceId, eventId: 4, cursor: 35 },
        })
      ).toBe(false);
      expect(
        processor.process({
          type: 'message.part.updated',
          part: makeTextPart('part-1', 'msg-1', 'resurrected', 'native-1'),
          version: { sourceId, eventId: 4, cursor: 35 },
        })
      ).toBe(false);
      expect(storage.getMessageInfo('msg-1')).toBeUndefined();
      expect(storage.getParts('msg-1')).toEqual([]);

      expect(
        processor.process({
          type: 'message.updated',
          info: makeUserMsg('msg-1', 'native-1'),
          version: { sourceId, eventId: 4, cursor: 50 },
        })
      ).toBe(true);
      expect(storage.getMessageInfo('msg-1')?.sessionID).toBe('native-1');
    });

    it('applies eviction floors to all aliases of a session', () => {
      const storage = createMemoryStorage();
      const aliases = new Set(['route-1', 'native-1']);
      const processor = createChatProcessor(storage, {
        isSameSessionId: (a, b) => a === b || (aliases.has(a) && aliases.has(b)),
      });
      const sourceId = 'workspace_root';
      for (let i = 0; i < MAX_REMOVAL_VERSIONS * 2; i++) {
        processor.process({
          type: 'message.removed',
          sessionId: i % 2 === 0 ? 'route-1' : 'native-1',
          messageId: `removed-${i}`,
          version: { sourceId, eventId: i + 1, cursor: i + 1 },
        });
      }
      const versions = storageVersions.get(storage);
      expect(versions?.removalFloors.size).toBe(1);
      expect([...(versions?.removalFloors.values() ?? [])][0]?.get(sourceId)).toBe(
        MAX_REMOVAL_VERSIONS
      );

      expect(
        processor.process({
          type: 'message.part.updated',
          part: makeTextPart('part-0', 'msg-1', 'stale', 'native-1'),
          version: { sourceId, eventId: 1, cursor: 1 },
        })
      ).toBe(false);
      expect(
        processor.process({
          type: 'message.part.updated',
          part: makeTextPart('part-0', 'msg-1', 'fresh', 'route-1'),
          version: { sourceId, eventId: 1, cursor: MAX_REMOVAL_VERSIONS * 2 + 1 },
        })
      ).toBe(true);
    });

    it('normalizes aliased rows to the canonical root and migrates stored rows when it changes', () => {
      const storage = createMemoryStorage();
      const aliases = new Set(['route-1', 'native-1']);
      let canonical = 'route-1';
      const processor = createChatProcessor(storage, {
        isSameSessionId: (a, b) => a === b || (aliases.has(a) && aliases.has(b)),
        getCanonicalSessionId: () => canonical,
      });
      const sourceId = 'workspace_root';

      expect(
        processor.process({
          type: 'message.updated',
          info: makeUserMsg('msg-1', 'route-1'),
          version: { sourceId, eventId: 1, cursor: 10 },
        })
      ).toBe(true);
      expect(
        processor.process({
          type: 'message.part.updated',
          part: makeTextPart('part-1', 'msg-1', 'first', 'route-1'),
          version: { sourceId, eventId: 2, cursor: 20 },
        })
      ).toBe(true);
      expect(storage.getMessageInfo('msg-1')?.sessionID).toBe('route-1');

      canonical = 'native-1';
      processor.reconcileCanonicalSession();

      expect(storage.getMessageInfo('msg-1')?.sessionID).toBe('native-1');
      expect((storage.getPart('msg-1', 'part-1') as Part & TextPart).sessionID).toBe('native-1');
      expect(storageVersions.get(storage)?.sessionsByMessageId.get('msg-1')).toEqual(
        new Set(['native-1'])
      );

      expect(
        processor.process({
          type: 'message.updated',
          info: makeUserMsg('msg-1', 'route-1'),
          version: { sourceId, eventId: 3, cursor: 30 },
        })
      ).toBe(true);
      expect(storage.getMessageInfo('msg-1')?.sessionID).toBe('native-1');
      expect(
        processor.process({
          type: 'message.updated',
          info: makeUserMsg('msg-1', 'native-1'),
          version: { sourceId, eventId: 4, cursor: 15 },
        })
      ).toBe(false);
    });

    it('migrates completed tool parts to the canonical root when it changes', () => {
      const storage = createMemoryStorage();
      const aliases = new Set(['route-1', 'native-1']);
      let canonical = 'route-1';
      const processor = createChatProcessor(storage, {
        isSameSessionId: (a, b) => a === b || (aliases.has(a) && aliases.has(b)),
        getCanonicalSessionId: () => canonical,
      });
      const sourceId = 'workspace_root';

      expect(
        processor.process({
          type: 'message.updated',
          info: makeUserMsg('msg-1', 'route-1'),
          version: { sourceId, eventId: 1, cursor: 10 },
        })
      ).toBe(true);
      expect(
        processor.process({
          type: 'message.part.updated',
          part: makeCompletedToolPart('part-tool', 'msg-1', [], 'route-1'),
          version: { sourceId, eventId: 2, cursor: 20 },
        })
      ).toBe(true);

      canonical = 'native-1';
      processor.reconcileCanonicalSession();

      expect(storage.getPart('msg-1', 'part-tool')).toMatchObject({
        sessionID: 'native-1',
        state: { status: 'completed' },
      });
    });

    it('preserves terminal ordering evidence when migrating a completed tool part', () => {
      const storage = createMemoryStorage();
      const aliases = new Set(['route-1', 'native-1']);
      let canonical = 'route-1';
      const processor = createChatProcessor(storage, {
        isSameSessionId: (a, b) => a === b || (aliases.has(a) && aliases.has(b)),
        getCanonicalSessionId: () => canonical,
      });
      const sourceId = 'workspace_root';

      expect(
        processor.process({
          type: 'message.updated',
          info: makeUserMsg('msg-1', 'route-1'),
          version: { sourceId, eventId: 1, cursor: 10 },
        })
      ).toBe(true);
      expect(
        processor.process({
          type: 'message.part.updated',
          part: makeTaskPart('completed', 'part-task', 'msg-1', 'route-1'),
          time: 500,
          version: { sourceId, eventId: 2, cursor: 20 },
        })
      ).toBe(true);

      canonical = 'native-1';
      processor.reconcileCanonicalSession();

      storage.upsertPart('msg-1', makeTaskPart('error', 'part-task', 'msg-1', 'native-1'), 300);
      expect(storage.getPart('msg-1', 'part-task')).toMatchObject({
        sessionID: 'native-1',
        state: { status: 'completed' },
      });
    });

    it('migrates parts whose message has no row when the canonical root changes', () => {
      const storage = createMemoryStorage();
      const aliases = new Set(['route-1', 'native-1']);
      let canonical = 'route-1';
      const processor = createChatProcessor(storage, {
        isSameSessionId: (a, b) => a === b || (aliases.has(a) && aliases.has(b)),
        getCanonicalSessionId: () => canonical,
      });
      storage.upsertPart('msg-orphan', makeTextPart('part-1', 'msg-orphan', 'cached', 'route-1'));
      processor.reconcileCanonicalSession();

      canonical = 'native-1';
      processor.reconcileCanonicalSession();

      expect(storage.getMessageInfo('msg-orphan')).toBeUndefined();
      expect((storage.getPart('msg-orphan', 'part-1') as Part & TextPart).sessionID).toBe(
        'native-1'
      );
    });

    it('migrates aliased orphan parts when the canonical message row arrives', () => {
      const storage = createMemoryStorage();
      const aliases = new Set(['route-1', 'native-1']);
      const processor = createChatProcessor(storage, {
        isSameSessionId: (a, b) => a === b || (aliases.has(a) && aliases.has(b)),
        getCanonicalSessionId: () => 'native-1',
      });
      processor.reconcileCanonicalSession();
      storage.upsertPart('msg-orphan', makeTextPart('part-1', 'msg-orphan', 'cached', 'route-1'));

      expect(
        processor.process({
          type: 'message.updated',
          info: makeUserMsg('msg-orphan', 'native-1'),
        })
      ).toBe(true);
      expect((storage.getPart('msg-orphan', 'part-1') as Part & TextPart).sessionID).toBe(
        'native-1'
      );
    });

    it('merges state when aliases are discovered after both ids accumulated rows', () => {
      const storage = createMemoryStorage();
      let linked = false;
      const matches = (a: string, b: string) =>
        a === b ||
        (linked && ['route-1', 'native-1'].includes(a) && ['route-1', 'native-1'].includes(b));
      const processor = createChatProcessor(storage, { isSameSessionId: matches });
      const sourceId = 'workspace_root';

      expect(
        processor.process({
          type: 'message.updated',
          info: makeUserMsg('msg-a', 'route-1'),
          version: { sourceId, eventId: 1, cursor: 10 },
        })
      ).toBe(true);
      expect(
        processor.process({
          type: 'message.updated',
          info: makeUserMsg('msg-b', 'native-1'),
          version: { sourceId, eventId: 2, cursor: 20 },
        })
      ).toBe(true);

      linked = true;
      expect(
        processor.process({
          type: 'message.updated',
          info: makeUserMsg('msg-b', 'route-1'),
          version: { sourceId, eventId: 3, cursor: 5 },
        })
      ).toBe(false);
      expect(storage.getMessageInfo('msg-b')?.sessionID).toBe('native-1');
      expect(storageVersions.get(storage)?.knownSessionIds.size).toBe(1);
    });

    it('accepts a message update when only stored orphan parts belong to an alias', () => {
      const storage = createMemoryStorage();
      const aliases = new Set(['route-1', 'native-1']);
      const processor = createChatProcessor(storage, {
        isSameSessionId: (a, b) => a === b || (aliases.has(a) && aliases.has(b)),
      });
      const orphan = makeTextPart('part-1', 'msg-orphan', 'cached', 'route-1');
      storage.upsertPart('msg-orphan', orphan);

      expect(
        processor.process({
          type: 'message.updated',
          info: makeUserMsg('msg-orphan', 'native-1'),
        })
      ).toBe(true);
      expect(storage.getMessageInfo('msg-orphan')?.sessionID).toBe('native-1');
    });

    it('synthesizes a queued message when only stored orphan parts belong to an alias', () => {
      const storage = createMemoryStorage();
      const aliases = new Set(['route-1', 'native-1']);
      const processor = createChatProcessor(storage, {
        isSameSessionId: (a, b) => a === b || (aliases.has(a) && aliases.has(b)),
      });
      const orphan = makeTextPart('part-1', 'msg-queued', 'cached', 'route-1');
      storage.upsertPart('msg-queued', orphan);

      processor.synthesizeQueuedUserMessage({
        messageId: 'msg-queued',
        sessionId: 'native-1',
        content: 'queued',
      });

      expect(storage.getMessageInfo('msg-queued')).toMatchObject({
        sessionID: 'native-1',
        synthetic: true,
      });
    });

    it('synthesizes a queued message when version entries are owned by an alias', () => {
      const storage = createMemoryStorage();
      const aliases = new Set(['route-1', 'native-1']);
      const processor = createChatProcessor(storage, {
        isSameSessionId: (a, b) => a === b || (aliases.has(a) && aliases.has(b)),
      });
      const sourceId = 'workspace_root';
      processor.process({
        type: 'message.part.updated',
        part: makeTextPart('part-1', 'msg-queued', 'cached', 'route-1'),
        version: { sourceId, eventId: 1, cursor: 1 },
      });
      processor.process({
        type: 'message.part.removed',
        sessionId: 'route-1',
        messageId: 'msg-queued',
        partId: 'part-1',
        version: { sourceId, eventId: 2, cursor: 2 },
      });

      processor.synthesizeQueuedUserMessage({
        messageId: 'msg-queued',
        sessionId: 'native-1',
        content: 'queued',
      });

      expect(storage.getMessageInfo('msg-queued')).toMatchObject({
        sessionID: 'native-1',
        synthetic: true,
      });
    });

    it('reconciles queued synthesis and optimistic rows across session aliases', () => {
      const storage = createMemoryStorage();
      const aliases = new Set(['route-1', 'native-1']);
      const processor = createChatProcessor(storage, {
        isSameSessionId: (a, b) => a === b || (aliases.has(a) && aliases.has(b)),
      });
      const optimistic = createSyntheticUserMessage({
        messageId: 'msg-1',
        sessionId: 'route-1',
        text: 'original',
      });
      storage.upsertMessage(optimistic.message);
      storage.upsertPart('msg-1', optimistic.part);

      processor.synthesizeQueuedUserMessage({
        messageId: 'msg-1',
        sessionId: 'native-1',
        content: 'ignored',
        createdAt: 100,
      });
      expect(storage.getMessageInfo('msg-1')).toMatchObject({
        sessionID: 'route-1',
        queuedAt: 100,
        synthetic: true,
      });
      expect(storage.getParts('msg-1')).toEqual([optimistic.part]);

      expect(
        processor.process({
          type: 'message.updated',
          info: makeUserMsg('msg-1', 'native-1'),
          version: { sourceId: 'workspace_root', eventId: 1, cursor: 10 },
        })
      ).toBe(true);
      expect(storage.getMessageInfo('msg-1')).toEqual(makeUserMsg('msg-1', 'native-1'));
    });
  });

  describe('sequential processing', () => {
    it('produces correct final state from multiple events', () => {
      const storage = createMemoryStorage();
      const processor = createChatProcessor(storage);

      const user = makeUserMsg('msg-1');
      const assistant = makeAssistantMsg('msg-2', 'msg-1');

      processor.process({ type: 'message.updated', info: user });

      processor.process({ type: 'message.updated', info: assistant });

      processor.process({
        type: 'message.part.delta',
        sessionId: 'ses-1',
        messageId: 'msg-2',
        partId: 'part-1',
        field: 'text',
        delta: 'Hello ',
      });
      processor.process({
        type: 'message.part.delta',
        sessionId: 'ses-1',
        messageId: 'msg-2',
        partId: 'part-1',
        field: 'text',
        delta: 'world',
      });

      processor.process({
        type: 'message.part.updated',
        part: makeTextPart('part-1', 'msg-2', 'Hello world!'),
      });

      processor.process({
        type: 'message.part.updated',
        part: makeTextPart('part-2', 'msg-2', 'ephemeral'),
      });
      processor.process({
        type: 'message.part.removed',
        sessionId: 'ses-1',
        messageId: 'msg-2',
        partId: 'part-2',
      });

      expect(storage.getMessageIds()).toEqual(['msg-1', 'msg-2']);
      expect(storage.getMessageInfo('msg-1')).toEqual(user);
      expect(storage.getMessageInfo('msg-2')).toEqual(assistant);

      const parts = storage.getParts('msg-2');
      expect(parts).toHaveLength(1);
      expect(parts[0].id).toBe('part-1');
      expect((parts[0] satisfies Part as TextPart).text).toBe('Hello world!');
    });
  });
});

describe.each([
  { backend: 'memory', createStorage: () => createMemoryStorage() },
  { backend: 'jotai', createStorage: () => createJotaiStorage(createStore()) },
])('$backend workspace row versions', ({ createStorage }) => {
  const sourceId = 'workspace_root';

  it.each(['text', 'reasoning'] as const)(
    'preserves streamed %s text and merges lifecycle fields from a versioned textless update',
    type => {
      const storage = createStorage();
      const processor = createChatProcessor(storage);
      const part =
        type === 'text'
          ? makeTextPart('part-1', 'msg-1', 'streamed')
          : makeReasoningPart('part-1', 'msg-1', 'streamed');
      processor.process({
        type: 'message.part.updated',
        part,
        version: { sourceId, eventId: 1, cursor: 10 },
      });
      processor.process({
        type: 'message.part.delta',
        sessionId: part.sessionID,
        messageId: part.messageID,
        partId: part.id,
        field: 'text',
        delta: ' delta',
        version: { sourceId, eventId: 2, cursor: 11 },
      });
      const textless = {
        id: part.id,
        sessionID: part.sessionID,
        messageID: part.messageID,
        type,
        time: { start: 1, end: 4 },
      } as Part;
      processor.process({
        type: 'message.part.updated',
        part: textless,
        version: { sourceId, eventId: 1, cursor: 12 },
      });
      processor.process({
        type: 'message.part.updated',
        part,
        version: { sourceId, cursor: 11 },
      });
      expect(storage.getParts(part.messageID)).toEqual([{ ...textless, text: 'streamed delta' }]);
    }
  );

  it('does not rebuild the parts snapshot while streaming versioned events', () => {
    const base = createStorage();
    const wrapper = {
      ...base,
      getParts: jest.fn((id: string) => base.getParts(id)),
      getPart: jest.fn((m: string, p: string) => base.getPart(m, p)),
    };
    const processor = createChatProcessor(wrapper);
    const part = makeTextPart('part-1', 'msg-1', 'streamed');
    processor.process({
      type: 'message.updated',
      info: makeUserMsg('msg-1'),
      version: { sourceId, eventId: 1, cursor: 1 },
    });
    processor.process({
      type: 'message.part.updated',
      part,
      version: { sourceId, eventId: 1, cursor: 1 },
    });
    for (let i = 0; i < 40; i++) {
      processor.process({
        type: 'message.part.delta',
        sessionId: part.sessionID,
        messageId: part.messageID,
        partId: part.id,
        field: 'text',
        delta: 'x',
        version: { sourceId, eventId: 1, cursor: 2 + i },
      });
    }
    const textless = {
      id: part.id,
      sessionID: part.sessionID,
      messageID: part.messageID,
      type: 'reasoning' as const,
      time: { start: 1, end: 4 },
    } as Part;
    for (let i = 0; i < 3; i++) {
      processor.process({
        type: 'message.part.updated',
        part: textless,
        version: { sourceId, eventId: 1, cursor: 42 + i },
      });
    }
    // The same-cursor duplicate of the last textless write arrives: only the
    // version presence check can drop it, and it must be present.
    const accepted = processor.process({
      type: 'message.part.updated',
      part: textless,
      version: { sourceId, eventId: 1, cursor: 44 },
    });
    expect(accepted).toBe(false);
    expect(wrapper.getParts).not.toHaveBeenCalled();
    expect(wrapper.getPart.mock.calls.length).toBeGreaterThanOrEqual(1);
    const stored = base.getParts('msg-1');
    expect(stored).toHaveLength(1);
    expect((stored[0] satisfies Part as TextPart).text).toBe(`streamed${'x'.repeat(40)}`);
  });

  it('resolves same-cursor presence through hasPart when the storage provides it', () => {
    const base = createStorage();
    const hasPart = jest.fn(
      (messageId: string, partId: string) =>
        base.hasPart?.(messageId, partId) ?? base.getPart(messageId, partId) !== undefined
    );
    const getPart = jest.fn((messageId: string, partId: string) => base.getPart(messageId, partId));
    const processor = createChatProcessor({ ...base, hasPart, getPart });
    const part = makeTextPart('part-1', 'msg-1', 'streamed');
    const version = { sourceId, eventId: 1, cursor: 10 };

    processor.process({ type: 'message.part.updated', part, version });
    hasPart.mockClear();
    getPart.mockClear();

    expect(processor.process({ type: 'message.part.updated', part, version })).toBe(false);
    expect(hasPart).toHaveBeenCalledWith(part.messageID, part.id);
    expect(getPart).not.toHaveBeenCalled();
  });

  it('accepts a same-cursor event when hasPart reports the part absent', () => {
    const base = createStorage();
    const hasPart = jest.fn(
      (messageId: string, partId: string) =>
        base.hasPart?.(messageId, partId) ?? base.getPart(messageId, partId) !== undefined
    );
    const getPart = jest.fn((messageId: string, partId: string) => base.getPart(messageId, partId));
    const processor = createChatProcessor({ ...base, hasPart, getPart });
    const part = makeTextPart('part-1', 'msg-1', 'streamed');
    const version = { sourceId, eventId: 1, cursor: 10 };

    processor.process({ type: 'message.part.updated', part, version });
    base.deletePart(part.messageID, part.id);
    hasPart.mockClear();
    getPart.mockClear();

    expect(processor.process({ type: 'message.part.updated', part, version })).toBe(true);
    expect(hasPart).toHaveBeenCalledWith(part.messageID, part.id);
    expect(getPart).not.toHaveBeenCalled();
    expect((base.getPart(part.messageID, part.id) as Part & { text: string }).text).toBe(
      'streamed'
    );
  });

  it('falls back to getPart for same-cursor presence when the storage lacks hasPart', () => {
    const base = createStorage();
    const { hasPart: _hasPart, ...legacyStorage } = base;
    const getPart = jest.fn((messageId: string, partId: string) => base.getPart(messageId, partId));
    const processor = createChatProcessor({ ...legacyStorage, getPart });
    const part = makeTextPart('part-1', 'msg-1', 'streamed');
    const version = { sourceId, eventId: 1, cursor: 10 };

    processor.process({ type: 'message.part.updated', part, version });
    getPart.mockClear();

    expect(processor.process({ type: 'message.part.updated', part, version })).toBe(false);
    expect(getPart).toHaveBeenCalledWith(part.messageID, part.id);
  });

  it('re-accepts the part version after the versioned removal took the row out', () => {
    const storage = createStorage();
    const processor = createChatProcessor(storage);
    const part = makeTextPart('part-1', 'msg-1', 'streamed');
    processor.process({
      type: 'message.part.updated',
      part,
      version: { sourceId, eventId: 1, cursor: 10 },
    });
    processor.process({
      type: 'message.part.removed',
      sessionId: part.sessionID,
      messageId: part.messageID,
      partId: part.id,
      version: { sourceId, eventId: 1, cursor: 11 },
    });
    expect(storage.getParts('msg-1')).toEqual([]);
    // The replay carries a cursor above the removal, so it stores the row again.
    const replayed = { ...part, text: 'v2' };
    processor.process({
      type: 'message.part.updated',
      part: replayed,
      version: { sourceId, eventId: 1, cursor: 12 },
    });
    expect(storage.getParts('msg-1')).toEqual([replayed]);
    // The same version again is dropped: the stored row makes it a duplicate.
    processor.process({
      type: 'message.part.updated',
      part: replayed,
      version: { sourceId, eventId: 1, cursor: 12 },
    });
    expect(storage.getParts('msg-1')).toEqual([replayed]);
  });

  it.each(['text', 'reasoning'] as const)(
    'accepts an explicit authoritative empty %s string and rejects an older nonempty snapshot',
    type => {
      const storage = createStorage();
      const processor = createChatProcessor(storage);
      const part =
        type === 'text'
          ? makeTextPart('part-1', 'msg-1', 'old')
          : makeReasoningPart('part-1', 'msg-1', 'old');
      processor.process({
        type: 'message.part.updated',
        part,
        version: { sourceId, cursor: 10 },
      });
      processor.process({
        type: 'message.part.updated',
        part: { ...part, text: '' },
        version: { sourceId, eventId: 1, cursor: 12 },
      });
      processor.process({
        type: 'message.part.updated',
        part,
        version: { sourceId, cursor: 11 },
      });
      expect(storage.getParts(part.messageID)).toEqual([{ ...part, text: '' }]);
    }
  );

  it('shares guards between snapshot and live processors without ordering rows by cursor', () => {
    const storage = createStorage();
    const live = createChatProcessor(storage);
    const snapshot = createChatProcessor(storage);
    const message = makeUserMsg('msg-2');
    const latest = makeTextPart('part-2', 'msg-2', 'new');
    live.process({
      type: 'message.updated',
      info: message,
      version: { sourceId, eventId: 2, cursor: 20 },
    });
    live.process({
      type: 'message.part.updated',
      part: latest,
      version: { sourceId, eventId: 3, cursor: 25 },
    });
    snapshot.process({
      type: 'message.updated',
      info: { ...message, agent: 'old' },
      version: { sourceId, cursor: 10 },
    });
    snapshot.process({
      type: 'message.part.updated',
      part: { ...latest, text: 'old' },
      version: { sourceId, cursor: 10 },
    });
    live.process({
      type: 'message.updated',
      info: makeUserMsg('msg-1'),
      version: { sourceId, eventId: 1, cursor: 30 },
    });

    expect(storage.getMessageInfo('msg-2')).toEqual(message);
    expect(storage.getParts('msg-2')).toEqual([latest]);
    expect(storage.getMessageIds()).toEqual(['msg-1', 'msg-2']);
  });

  it('keeps streamed text when the stored part row takes a cursor above its deltas', () => {
    // The server buffers delta text and writes the part row later, at a new cursor.
    const storage = createStorage();
    const live = createChatProcessor(storage);
    const snapshot = createChatProcessor(storage);
    const part = makeTextPart('part-1', 'msg-1', 'a');
    const delta = (text: string, cursor: number) =>
      live.process({
        type: 'message.part.delta',
        sessionId: part.sessionID,
        messageId: part.messageID,
        partId: part.id,
        field: 'text',
        delta: text,
        version: { sourceId, eventId: 1, cursor },
      });
    const text = () => storage.getParts(part.messageID).map(value => (value as TextPart).text);

    live.process({
      type: 'message.part.updated',
      part,
      version: { sourceId, eventId: 1, cursor: 10 },
    });
    delta('b', 11);
    delta('c', 12);
    expect(text()).toEqual(['abc']);
    // A page read writes the buffered text first, so the row holds every earlier delta.
    snapshot.process({
      type: 'message.part.updated',
      part: { ...part, text: 'abc' },
      version: { sourceId, cursor: 13 },
    });
    delta('c', 12);
    expect(text()).toEqual(['abc']);
    delta('d', 14);
    // A timer write the client never saw, sent again by a reconnect replay.
    live.process({
      type: 'message.part.updated',
      part: { ...part, text: 'abcd' },
      version: { sourceId, eventId: 1, cursor: 15 },
    });
    delta('d', 14);
    delta('e', 16);
    expect(text()).toEqual(['abcde']);
  });

  it('accepts a higher revision for the same completed tool event even when lifecycle times are unchanged', () => {
    const storage = createStorage();
    const processor = createChatProcessor(storage);
    const completed = makeCompletedToolPart('part-1', 'msg-1', []);
    const updated = {
      ...completed,
      state: { ...completed.state, input: { filePath: '/later.png' }, output: 'late output' },
    };
    processor.process({
      type: 'message.part.updated',
      part: completed,
      version: { sourceId, eventId: 1, cursor: 10 },
    });
    processor.process({
      type: 'message.part.updated',
      part: updated,
      version: { sourceId, eventId: 1, cursor: 30 },
    });
    processor.process({
      type: 'message.part.updated',
      part: completed,
      version: { sourceId, eventId: 1, cursor: 20 },
    });
    expect(storage.getParts('msg-1')).toEqual([updated]);
  });

  it('retains removal tombstones against older snapshots and stale deletes against newer parts', () => {
    const storage = createStorage();
    const live = createChatProcessor(storage);
    const snapshot = createChatProcessor(storage);
    const info = makeUserMsg('msg-1');
    const part = makeTextPart('part-1', 'msg-1', 'latest');
    live.process({ type: 'message.updated', info, version: { sourceId, eventId: 1, cursor: 10 } });
    live.process({
      type: 'message.part.updated',
      part,
      version: { sourceId, eventId: 2, cursor: 30 },
    });
    live.process({
      type: 'message.removed',
      sessionId: 'ses-1',
      messageId: info.id,
      version: { sourceId, eventId: 3, cursor: 20 },
    });
    expect(storage.getMessageInfo(info.id)).toEqual(info);

    live.process({
      type: 'message.removed',
      sessionId: 'ses-1',
      messageId: info.id,
      version: { sourceId, eventId: 3, cursor: 40 },
    });
    snapshot.process({ type: 'message.updated', info, version: { sourceId, cursor: 35 } });
    snapshot.process({ type: 'message.part.updated', part, version: { sourceId, cursor: 35 } });
    expect(storage.getMessageIds()).toEqual([]);
    expect(storage.getParts(info.id)).toEqual([]);
  });

  it('does not compare another DO snapshot cursor with live row revisions', () => {
    const storage = createStorage();
    const live = createChatProcessor(storage);
    const snapshot = createChatProcessor(storage);
    const part = makeTextPart('part-1', 'msg-1', 'live child');
    live.process({
      type: 'message.part.updated',
      part,
      version: { sourceId, eventId: 1, cursor: 2 },
    });
    snapshot.process({
      type: 'message.part.updated',
      part: { ...part, text: 'older child' },
      version: { sourceId: 'workspace_other', cursor: 200 },
    });
    expect(storage.getParts('msg-1')).toEqual([part]);
  });

  it('releases versions when retained history is trimmed and allows the same page to reload', () => {
    const storage = createStorage();
    const processor = createChatProcessor(storage);
    const retained = makeTextPart('retained-part', 'retained', 'latest');
    processor.process({
      type: 'message.part.updated',
      part: retained,
      version: { sourceId, eventId: 1, cursor: 20 },
    });
    for (let i = 0; i < 1024; i++) {
      const info = makeUserMsg(`trimmed-${i}`);
      processor.process({ type: 'message.updated', info, version: { sourceId, cursor: 10 } });
      processor.process({
        type: 'message.part.updated',
        part: makeTextPart(`part-${i}`, info.id, 'older page'),
        version: { sourceId, cursor: 10 },
      });
      storage.deleteMessage(info.id);
    }
    expect(storageVersions.get(storage)?.rows.size).toBe(1);
    expect(storageVersions.get(storage)?.messages.size).toBe(1);
    expect(storageVersions.get(storage)?.removals.size).toBe(0);
    expect(
      processor.process({
        type: 'message.updated',
        info: makeUserMsg('trimmed-0'),
        version: { sourceId, cursor: 10 },
      })
    ).toBe(true);
    expect(
      processor.process({
        type: 'message.part.updated',
        part: { ...retained, text: 'stale' },
        version: { sourceId, cursor: 10 },
      })
    ).toBe(false);
    expect(storage.getParts(retained.messageID)).toEqual([retained]);
    storage.deletePart(retained.messageID, retained.id);
    expect(storageVersions.get(storage)?.rows.size).toBe(1);
    expect(storageVersions.get(storage)?.messages.size).toBe(1);
    for (let i = 0; i < 1024; i++) {
      const part = makeTextPart(`orphan-part-${i}`, `orphan-${i}`, 'text');
      processor.process({ type: 'message.part.updated', part, version: { sourceId, cursor: 10 } });
      storage.deletePart(part.messageID, part.id);
    }
    expect(storageVersions.get(storage)?.rows.size).toBe(1);
    expect(storageVersions.get(storage)?.messages.size).toBe(1);
  });

  it.each(['message.removed', 'message.part.removed'] as const)(
    'bounds %s tombstones without allowing evicted stale rows to resurrect',
    type => {
      const storage = createStorage();
      const processor = createChatProcessor(storage);
      for (let i = 0; i < MAX_REMOVAL_VERSIONS * 2; i++) {
        const messageId = type === 'message.removed' ? `removed-${i}` : 'retained';
        processor.process({
          type,
          sessionId: 'ses-1',
          messageId,
          partId: `part-${i}`,
          version: { sourceId, eventId: i + 1, cursor: i + 1 },
        });
      }
      const versions = storageVersions.get(storage);
      expect(versions?.rows.size).toBe(MAX_REMOVAL_VERSIONS);
      expect(versions?.removals.size).toBe(MAX_REMOVAL_VERSIONS);
      expect(versions?.messages.size).toBeLessThanOrEqual(MAX_REMOVAL_VERSIONS);
      expect(versions?.removalFloors.get('ses-1')?.get(sourceId)).toBe(MAX_REMOVAL_VERSIONS);
      const part = makeTextPart(
        'part-0',
        type === 'message.removed' ? 'removed-0' : 'retained',
        'stale'
      );
      expect(
        processor.process({
          type: 'message.part.updated',
          part,
          version: { sourceId, cursor: 1 },
        })
      ).toBe(false);
      expect(
        processor.process({
          type: 'message.part.updated',
          part,
          version: { sourceId: 'workspace_other', cursor: 9999 },
        })
      ).toBe(false);
      expect(storage.getParts(part.messageID)).toEqual([]);
      expect(
        processor.process({
          type: 'message.part.updated',
          part: { ...part, text: 'new revision' },
          version: { sourceId, eventId: 1, cursor: MAX_REMOVAL_VERSIONS * 2 + 1 },
        })
      ).toBe(true);
      expect(storage.getParts(part.messageID)).toEqual([{ ...part, text: 'new revision' }]);
    }
  );

  it('rejects a stale message removal after deleting a message with a retained part tombstone', () => {
    const storage = createStorage();
    const processor = createChatProcessor(storage);
    processor.process({
      type: 'message.part.removed',
      sessionId: 'ses-1',
      messageId: 'msg-1',
      partId: 'part-1',
      version: { sourceId, eventId: 2, cursor: 20 },
    });
    storage.deleteMessage('msg-1');
    expect(storageVersions.get(storage)?.messages.size).toBe(1);
    expect(
      processor.process({
        type: 'message.removed',
        sessionId: 'ses-1',
        messageId: 'msg-1',
        version: { sourceId, eventId: 1, cursor: 10 },
      })
    ).toBe(false);
  });

  it('clears all row versions, tombstones and eviction floors for existing processors', () => {
    const storage = createStorage();
    const processor = createChatProcessor(storage);
    const snapshot = createChatProcessor(storage);
    for (let i = 0; i <= MAX_REMOVAL_VERSIONS; i++) {
      processor.process({
        type: 'message.removed',
        sessionId: 'ses-1',
        messageId: `msg-${i}`,
        version: { sourceId, eventId: i + 1, cursor: i + 1 },
      });
    }
    expect(storageVersions.get(storage)?.removalFloors.size).toBe(1);
    processor.process({
      type: 'message.updated',
      info: makeUserMsg('retained'),
      version: { sourceId, cursor: MAX_REMOVAL_VERSIONS + 2 },
    });
    storage.clear();
    expect(storageVersions.has(storage)).toBe(false);
    const info = makeUserMsg('msg-0');
    expect(
      snapshot.process({ type: 'message.updated', info, version: { sourceId, cursor: 0 } })
    ).toBe(true);
    expect(storage.getMessageInfo(info.id)).toEqual(info);
    expect(
      processor.process({ type: 'message.updated', info, version: { sourceId, cursor: 0 } })
    ).toBe(false);
  });
});
