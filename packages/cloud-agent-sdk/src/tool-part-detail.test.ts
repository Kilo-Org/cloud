import type { Part } from './types';
import { upsertPartDroppingStaleSyntheticParts } from './storage/helpers';
import { cloudSessionMessagesPageSchema } from './cloud-conversation-schemas';
import { parseKilo2FileReferences } from './kilo2-source-messages';
import {
  isPreviewOfStoredTool,
  readToolDetailMarker,
  readToolPartDetail,
  toolDetailMarkerSchema,
  toolPartDetailRequest,
} from './tool-part-detail';

const marker = {
  version: 1,
  revision: 12,
  omitted: ['output'],
  omittedCount: 1,
  omittedBytes: 50_000,
};

function tool(overrides: { output?: string; cloudDetail?: unknown; end?: number } = {}): Part {
  return {
    id: 'prt_1',
    messageID: 'msg_1',
    sessionID: 'ses_1',
    type: 'tool',
    callID: 'call_1',
    tool: 'bash',
    state: {
      status: 'completed',
      input: { command: 'ls' },
      output: overrides.output ?? 'complete output',
      title: 'ls',
      metadata: {},
      time: { start: 1, end: overrides.end ?? 2 },
    },
    ...(overrides.cloudDetail === undefined ? {} : { cloudDetail: overrides.cloudDetail }),
  } as Part;
}

const preview = tool({ output: 'comp', cloudDetail: marker });

describe('tool detail markers', () => {
  test('reads only valid markers', () => {
    expect(readToolDetailMarker(preview)).toEqual(marker);
    expect(readToolDetailMarker(tool())).toBeUndefined();
    expect(readToolDetailMarker(tool({ cloudDetail: { version: 2 } }))).toBeUndefined();
  });

  test('skips marker schema parsing for absent, null, primitive, and array markers', () => {
    const parse = jest.spyOn(toolDetailMarkerSchema, 'safeParse');
    try {
      for (const cloudDetail of [undefined, null, 'marker', 7, [], true]) {
        const part = cloudDetail === undefined ? tool() : { ...tool(), cloudDetail };
        expect(readToolDetailMarker(part)).toBeUndefined();
      }
      expect(parse).not.toHaveBeenCalled();
      expect(readToolDetailMarker(preview)).toEqual(marker);
      expect(parse).toHaveBeenCalledTimes(1);
    } finally {
      parse.mockRestore();
    }
  });

  test('builds detail requests only for previews', () => {
    expect(toolPartDetailRequest(preview)).toEqual({
      messageId: 'msg_1',
      partId: 'prt_1',
      callId: 'call_1',
    });
    expect(toolPartDetailRequest(tool())).toBeUndefined();
  });
});

describe('readToolPartDetail', () => {
  test('returns the complete v1 part for the requested preview', () => {
    expect(
      readToolPartDetail(
        { kind: 'found', source: { version: 'v1' }, revision: 12, part: tool() },
        preview
      )
    ).toEqual({ kind: 'found', revision: 12, part: tool() });
  });

  test('treats another part, a preview, or a missing row as absent rather than empty', () => {
    const other = { ...tool(), id: 'prt_2' };
    for (const part of [other, preview]) {
      expect(
        readToolPartDetail({ kind: 'found', source: { version: 'v1' }, revision: 1, part }, preview)
      ).toEqual({ kind: 'not_found' });
    }
    expect(readToolPartDetail({ kind: 'not_found' }, preview)).toEqual({ kind: 'not_found' });
    expect(readToolPartDetail({ kind: 'too_large', bytes: 9 }, preview)).toEqual({
      kind: 'too_large',
      bytes: 9,
    });
    expect(() => readToolPartDetail({ kind: 'unexpected' }, preview)).toThrow();
  });

  test('projects native v2 details with the same part identity as history', () => {
    const source = {
      version: 'v2' as const,
      session: {
        id: 'ses_native',
        location: { directory: '/workspace/app' },
        time: { created: 1, updated: 2 },
      },
    };
    const entry = (text: string, cloudDetail?: unknown) => ({
      type: 'tool',
      id: 'call_native',
      name: 'shell',
      state: { status: 'completed', input: { command: 'cat' }, content: [{ type: 'text', text }] },
      time: { created: 1, completed: 2 },
      ...(cloudDetail === undefined ? {} : { cloudDetail }),
    });
    const message = (content: unknown[]) => ({
      id: 'msg_native',
      type: 'assistant',
      time: { created: 1 },
      content,
    });
    const page = cloudSessionMessagesPageSchema.parse({
      kind: 'success',
      source,
      info: { id: 'ses_native' },
      messages: [{ message: message([{ type: 'text', text: 'hi' }, entry('pre', marker)]) }],
      nextCursor: null,
      omittedItemCount: 0,
      updateCursor: 12,
      totalCostMicrodollars: 0,
    });
    const projected = page?.messages[0]?.parts.find(part => part.type === 'tool');
    expect(projected && readToolDetailMarker(projected)).toEqual(marker);
    if (!projected) throw new Error('missing projected tool');
    const detail = readToolPartDetail(
      {
        kind: 'found',
        source,
        revision: 12,
        message: message([{ type: 'text', text: 'hi' }, entry('complete native output')]),
      },
      projected
    );
    expect(detail).toMatchObject({
      kind: 'found',
      part: { id: projected.id, state: { output: 'complete native output' } },
    });
  });

  test('isolates the target native tool from malformed or unresolved sibling content', () => {
    const source = {
      version: 'v2' as const,
      session: {
        id: 'ses_native',
        location: { directory: '/workspace/app' },
        time: { created: 1, updated: 2 },
      },
    };
    const message = {
      id: 'msg_isolated',
      type: 'assistant',
      time: { created: 1 },
      content: [
        { type: 'tool', id: 'call_bad', name: 'shell', state: { status: 'bogus', input: {} } },
        {
          type: 'tool',
          id: 'call_unresolved',
          name: 'browser',
          state: {
            status: 'completed',
            input: {},
            content: [{ type: 'file', uri: 'media:///private/sibling.png', mime: 'image/png' }],
          },
        },
        {
          type: 'tool',
          id: 'call_target',
          name: 'subagent',
          state: {
            status: 'completed',
            input: { agent: 'explore' },
            metadata: { sessionID: 'child_session' },
            content: [
              { type: 'text', text: 'line 1' },
              { type: 'text', text: 'line 2' },
            ],
          },
          time: { created: 1, completed: 3 },
        },
      ],
    };
    const preview = {
      id: 'msg_isolated_000002',
      messageID: 'msg_isolated',
      sessionID: 'ses_native',
      type: 'tool',
      callID: 'call_target',
      tool: 'task',
      state: {
        status: 'completed',
        input: {},
        output: 'preview',
        title: 'subagent',
        metadata: {},
        time: { start: 1, end: 2 },
      },
      cloudDetail: marker,
    } as Part;
    const detail = readToolPartDetail({ kind: 'found', source, revision: 12, message }, preview);
    expect(detail).toEqual({
      kind: 'found',
      revision: 12,
      part: {
        id: preview.id,
        messageID: preview.messageID,
        sessionID: preview.sessionID,
        type: 'tool',
        callID: 'call_target',
        tool: 'task',
        state: {
          status: 'completed',
          input: { agent: 'explore', subagent_type: 'explore' },
          metadata: { sessionID: 'child_session', sessionId: 'child_session' },
          title: 'subagent',
          output: 'line 1\nline 2',
          time: { start: 1, end: 3 },
        },
      },
    });
  });

  test('degrades malformed or unsupported target native entries to absent', () => {
    const source = {
      version: 'v2' as const,
      session: {
        id: 'ses_native',
        location: { directory: '/workspace/app' },
        time: { created: 1, updated: 2 },
      },
    };
    const preview = {
      id: 'msg_target_000000',
      messageID: 'msg_target',
      sessionID: 'ses_native',
      type: 'tool',
      callID: 'call_target',
      tool: 'bash',
      state: {
        status: 'completed',
        input: {},
        output: 'preview',
        title: 'shell',
        metadata: {},
        time: { start: 1, end: 2 },
      },
      cloudDetail: marker,
    } as Part;
    for (const target of [
      { type: 'tool', id: 'call_target', name: 'shell', state: { status: 'bogus', input: {} } },
      { type: 'text', text: 'not a tool' },
      { type: 'tool', id: 'call_target', name: 'shell' },
    ]) {
      expect(
        readToolPartDetail(
          {
            kind: 'found',
            source,
            revision: 12,
            message: {
              id: 'msg_target',
              type: 'assistant',
              time: { created: 1 },
              content: [target],
            },
          },
          preview
        )
      ).toEqual({ kind: 'not_found' });
    }
  });

  test('withholds a permanent target attachment without blocking the tool part', () => {
    const source = {
      version: 'v2' as const,
      session: {
        id: 'ses_native',
        location: { directory: '/workspace/app' },
        time: { created: 1, updated: 2 },
      },
    };
    const message = {
      id: 'msg_permanent',
      type: 'assistant',
      time: { created: 1 },
      content: [
        {
          type: 'tool',
          id: 'call_permanent',
          name: 'browser',
          state: {
            status: 'completed',
            input: {},
            content: [
              { type: 'file', uri: 'https://example.com/shot.png', mime: 'image/png' },
              { type: 'text', text: 'browser result' },
            ],
          },
        },
      ],
    };
    const preview = {
      id: 'msg_permanent_000000',
      messageID: 'msg_permanent',
      sessionID: 'ses_native',
      type: 'tool',
      callID: 'call_permanent',
      tool: 'browser',
      state: {
        status: 'completed',
        input: {},
        output: 'preview',
        title: 'browser',
        metadata: {},
        time: { start: 1, end: 2 },
      },
      cloudDetail: marker,
    } as Part;
    expect(
      readToolPartDetail({ kind: 'found', source, revision: 12, message }, preview)
    ).toMatchObject({
      kind: 'found',
      part: { id: preview.id, state: { status: 'completed', output: 'browser result' } },
    });
  });

  test('does not inspect sibling content entries when reading a native detail', () => {
    const source = {
      version: 'v2' as const,
      session: {
        id: 'ses_native',
        location: { directory: '/workspace/app' },
        time: { created: 1, updated: 2 },
      },
    };
    let siblingReads = 0;
    const sibling = new Proxy(
      {
        type: 'tool',
        id: 'call_sibling',
        name: 'shell',
        state: {
          status: 'completed',
          input: { command: 'echo sibling' },
          content: [{ type: 'text', text: 'sibling' }],
        },
      },
      {
        get(target, property, receiver) {
          siblingReads += 1;
          return Reflect.get(target, property, receiver);
        },
      }
    );
    const content = Array.from({ length: 50 }, () => sibling);
    content.push({
      type: 'tool',
      id: 'call_target',
      name: 'shell',
      state: {
        status: 'completed',
        input: { command: 'echo target' },
        content: [{ type: 'text', text: 'target' }],
      },
    });
    const message = { id: 'msg_work', type: 'assistant', time: { created: 1 }, content };
    const preview = {
      id: 'msg_work_000050',
      messageID: 'msg_work',
      sessionID: 'ses_native',
      type: 'tool',
      callID: 'call_target',
      tool: 'bash',
      state: {
        status: 'completed',
        input: {},
        output: 'preview',
        title: 'shell',
        metadata: {},
        time: { start: 1, end: 2 },
      },
      cloudDetail: marker,
    } as Part;
    expect(
      readToolPartDetail({ kind: 'found', source, revision: 12, message }, preview)
    ).toMatchObject({ kind: 'found', part: { id: preview.id } });
    expect(siblingReads).toBe(0);
  });

  test('degrades a native detail with an unresolved attachment to absent', () => {
    const source = {
      version: 'v2' as const,
      session: {
        id: 'ses_native',
        location: { directory: '/workspace/app' },
        time: { created: 1, updated: 2 },
      },
    };
    const message = {
      id: 'msg_unresolved_detail',
      type: 'assistant',
      time: { created: 1 },
      content: [
        {
          type: 'tool',
          id: 'call_unresolved',
          name: 'browser',
          state: {
            status: 'completed',
            input: {},
            content: [
              { type: 'file', uri: 'media:///private/shot.png', mime: 'image/png' },
              { type: 'text', text: 'browser result' },
            ],
          },
        },
      ],
    };
    const projectedPreview = cloudSessionMessagesPageSchema.parse({
      kind: 'success',
      source,
      info: { id: 'ses_native' },
      messages: [{ message }],
      nextCursor: null,
      omittedItemCount: 1,
      updateCursor: 12,
      totalCostMicrodollars: 0,
    });
    // The history page already omits this message, so the detail request is
    // exercised with the same message a page would have projected when the
    // attachment resolved; the unresolved detail response must stay absent.
    expect(projectedPreview?.messages).toHaveLength(0);
    expect(
      readToolPartDetail({ kind: 'found', source, revision: 12, message }, {
        id: 'msg_unresolved_detail',
        messageID: 'msg_unresolved_detail',
        sessionID: 'ses_native',
        type: 'tool',
        callID: 'call_unresolved',
        tool: 'browser',
        state: {
          status: 'completed',
          input: {},
          output: 'browser preview',
          title: 'browser',
          metadata: {},
          time: { start: 1, end: 2 },
        },
        cloudDetail: {
          version: 1,
          revision: 12,
          omitted: ['output'],
          omittedCount: 1,
          omittedBytes: 10,
        },
      } as Part)
    ).toEqual({ kind: 'not_found' });
  });

  test('degrades a native detail whose user file is storage-free to absent', () => {
    const source = {
      version: 'v2' as const,
      session: {
        id: 'ses_native',
        location: { directory: '/workspace/app' },
        time: { created: 1, updated: 2 },
      },
    };
    // A user file with neither bytes nor a uri cannot project, and the
    // per-message schema rejects it before the guard: the detail response must
    // still stay absent instead of failing the caller.
    const detail = readToolPartDetail(
      {
        kind: 'found',
        source,
        revision: 12,
        message: {
          id: 'msg_storage_free_detail',
          type: 'user',
          time: { created: 1 },
          text: 'attached',
          files: [{ mime: 'image/png', source: { type: 'inline' } }],
        },
      },
      {
        id: 'msg_storage_free_detail',
        messageID: 'msg_storage_free_detail',
        sessionID: 'ses_native',
        type: 'tool',
        callID: 'call_storage_free',
        tool: 'browser',
        state: {
          status: 'completed',
          input: {},
          output: 'browser preview',
          title: 'browser',
          metadata: {},
          time: { start: 1, end: 2 },
        },
        cloudDetail: {
          version: 1,
          revision: 12,
          omitted: ['output'],
          omittedCount: 1,
          omittedBytes: 10,
        },
      } as Part
    );
    expect(detail).toEqual({ kind: 'not_found' });
  });
});

describe('native file references', () => {
  test('collects more tool file references than the engine call-argument limit', () => {
    const fileCount = 200_000;
    const content = Array.from({ length: fileCount }, (_, index) => ({
      type: 'file',
      uri: `https://example.test/${index}.png`,
      mime: 'image/png',
    }));
    const references = parseKilo2FileReferences({
      id: 'msg_large_files',
      type: 'assistant',
      time: { created: 1 },
      content: [
        {
          type: 'tool',
          id: 'call_large_files',
          name: 'browser',
          state: { status: 'completed', input: {}, content },
        },
      ],
    } as never);
    expect(references).toHaveLength(fileCount);
    expect(references[0]).toMatchObject({
      uri: 'https://example.test/0.png',
      fileIndex: 0,
      contentIndex: 0,
    });
    expect(references[fileCount - 1]).toMatchObject({
      uri: `https://example.test/${fileCount - 1}.png`,
      fileIndex: fileCount - 1,
      contentIndex: 0,
    });
  });
});

describe('preview merge guard', () => {
  test('keeps a complete stored call when a preview of the same call arrives', () => {
    expect(isPreviewOfStoredTool(tool(), preview)).toBe(true);
    const evidence = new Map<string, number>();
    const stored = upsertPartDroppingStaleSyntheticParts('msg_1', [], tool(), undefined, evidence);
    expect(
      upsertPartDroppingStaleSyntheticParts('msg_1', stored, preview, undefined, evidence, true)
    ).toBe(stored);
  });

  test('accepts complete updates and previews of a different settled call', () => {
    expect(isPreviewOfStoredTool(preview, tool())).toBe(false);
    expect(isPreviewOfStoredTool(tool(), tool({ cloudDetail: marker, end: 5 }))).toBe(false);
    expect(isPreviewOfStoredTool(tool(), { ...preview, callID: 'call_2' } as Part)).toBe(false);
    expect(isPreviewOfStoredTool(preview, preview)).toBe(false);
    const evidence = new Map<string, number>();
    const stored = upsertPartDroppingStaleSyntheticParts('msg_1', [], preview, undefined, evidence);
    expect(
      upsertPartDroppingStaleSyntheticParts('msg_1', stored, tool(), undefined, evidence, true)
    ).toEqual([tool()]);
  });

  test('previews compare settled identity without serializing and skip schema for non-tool parts', () => {
    const parse = jest.spyOn(toolDetailMarkerSchema, 'safeParse');
    const stringify = jest.spyOn(JSON, 'stringify');
    try {
      const textIncoming = {
        id: 'p2',
        messageID: 'm',
        sessionID: 's',
        type: 'text',
        text: 'preview',
        cloudDetail: marker,
      } as unknown as Part;
      const textExisting = {
        id: 'p2',
        messageID: 'm',
        sessionID: 's',
        type: 'text',
        text: 'complete',
      } as unknown as Part;
      expect(isPreviewOfStoredTool(textExisting, textIncoming)).toBe(false);
      expect(parse).not.toHaveBeenCalled();
      expect(stringify).not.toHaveBeenCalled();

      expect(isPreviewOfStoredTool(tool(), preview)).toBe(true);
      expect(stringify).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
      stringify.mockRestore();
    }
  });

  test('a preview whose state cannot be read is not a preview of the stored call', () => {
    const stateOnlyPreview = {
      ...tool({ cloudDetail: marker }),
      state: { status: 'completed' },
    } as unknown as Part;
    expect(() => isPreviewOfStoredTool(tool(), stateOnlyPreview)).not.toThrow();
    expect(isPreviewOfStoredTool(tool(), stateOnlyPreview)).toBe(false);
  });
});
