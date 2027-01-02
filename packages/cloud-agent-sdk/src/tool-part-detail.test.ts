import { kilo2MessageSchema } from '@kilocode/session-ingest-contracts';
import type { Part } from './types';
import { upsertPartDroppingStaleSyntheticParts } from './storage/helpers';
import {
  cloudSessionMessagesPageInputSchema,
  cloudSessionMessagesPageSchema,
} from './cloud-conversation-schemas';
import {
  cloudToolPartDetailInputSchema,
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

describe('stored Kilo session id read contracts', () => {
  test('accepts pre-canonical stored Kilo session ids and rejects unsafe ids', () => {
    const sessionId = 'workspace_11111111-1111-4111-8111-111111111111';
    const page = { sessionId, kiloSessionId: 'legacy-session-id' };
    expect(cloudSessionMessagesPageInputSchema.parse(page)).toEqual(page);

    const detail = {
      sessionId,
      kiloSessionId: 'legacy-session-id',
      messageId: 'msg_1',
      partId: 'prt_1',
    };
    expect(cloudToolPartDetailInputSchema.parse(detail)).toEqual(detail);

    for (const kiloSessionId of ['', 'x'.repeat(256), 'legacy/session', 'legacy session', '..']) {
      expect(
        cloudSessionMessagesPageInputSchema.safeParse({ ...page, kiloSessionId }).success
      ).toBe(false);
      expect(cloudToolPartDetailInputSchema.safeParse({ ...detail, kiloSessionId }).success).toBe(
        false
      );
    }
    expect(
      cloudSessionMessagesPageInputSchema.safeParse({ ...page, sessionId: 'legacy-session' })
        .success
    ).toBe(false);
    expect(
      cloudToolPartDetailInputSchema.safeParse({ ...detail, sessionId: 'legacy-session' }).success
    ).toBe(false);
  });
});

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

  test('projects only the requested entry when sibling entries are malformed or have unresolved assets', () => {
    const source = {
      version: 'v2' as const,
      session: {
        id: 'ses_siblings',
        location: { directory: '/workspace/app' },
        time: { created: 1, updated: 2 },
      },
    };
    const message = {
      id: 'msg_siblings',
      type: 'assistant',
      time: { created: 1 },
      content: [
        { type: 'text', text: 42 },
        {
          type: 'tool',
          id: 'call_bad',
          name: 'shell',
          state: {
            status: 'completed',
            input: {},
            content: [{ type: 'file' }],
          },
          time: { created: 1, completed: 2 },
        },
        {
          type: 'tool',
          id: 'call_media',
          name: 'browser',
          state: {
            status: 'completed',
            input: {},
            content: [{ type: 'file', uri: 'media:///private/shot.png', mime: 'image/png' }],
          },
          time: { created: 1, completed: 2 },
        },
        {
          type: 'tool',
          id: 'call_target',
          name: 'shell',
          state: {
            status: 'completed',
            input: { command: 'cat' },
            content: [{ type: 'text', text: 'target output' }],
          },
          time: { created: 1, completed: 2 },
        },
      ],
    };
    const detail = readToolPartDetail({ kind: 'found', source, revision: 12, message }, {
      id: 'msg_siblings_000003',
      messageID: 'msg_siblings',
      sessionID: 'ses_siblings',
      type: 'tool',
      callID: 'call_target',
      tool: 'bash',
      state: {
        status: 'completed',
        input: { command: 'cat' },
        output: 'preview',
        title: 'shell',
        metadata: {},
        time: { start: 1, end: 2 },
      },
      cloudDetail: marker,
    } as Part);
    expect(detail).toMatchObject({
      kind: 'found',
      revision: 12,
      part: {
        id: 'msg_siblings_000003',
        messageID: 'msg_siblings',
        sessionID: 'ses_siblings',
        type: 'tool',
        state: { output: 'target output' },
      },
    });
  });

  test('applies the compaction content offset and rejects non-canonical or suffixed part ids', () => {
    const source = {
      version: 'v2' as const,
      session: {
        id: 'ses_comp',
        location: { directory: '/workspace/app' },
        time: { created: 1, updated: 2 },
      },
    };
    const message = {
      id: 'msg_comp',
      type: 'compaction',
      time: { created: 1 },
      content: [
        {
          type: 'tool',
          id: 'call_comp',
          name: 'shell',
          state: {
            status: 'completed',
            input: {},
            content: [{ type: 'text', text: 'compaction tool' }],
          },
          time: { created: 1, completed: 2 },
        },
      ],
    };
    const previewWithId = (id: string) =>
      ({
        id,
        messageID: 'msg_comp',
        sessionID: 'ses_comp',
        type: 'tool',
        callID: 'call_comp',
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
      }) as Part;
    expect(
      readToolPartDetail(
        { kind: 'found', source, revision: 4, message },
        previewWithId('msg_comp_000001')
      )
    ).toMatchObject({
      kind: 'found',
      revision: 4,
      part: { id: 'msg_comp_000001', state: { output: 'compaction tool' } },
    });
    for (const id of [
      'msg_comp_000000',
      'msg_comp_000001_summary',
      'msg_comp_000001_file_0',
      'msg_comp_1',
      'msg_comp_000002',
    ]) {
      expect(
        readToolPartDetail({ kind: 'found', source, revision: 4, message }, previewWithId(id))
      ).toEqual({ kind: 'not_found' });
    }
  });

  test('keeps targeted attachment handling for inline, permanent, and unresolved references', () => {
    const source = {
      version: 'v2' as const,
      session: {
        id: 'ses_attach',
        location: { directory: '/workspace/app' },
        time: { created: 1, updated: 2 },
      },
    };
    const detailFor = (content: unknown[]) =>
      readToolPartDetail(
        {
          kind: 'found',
          source,
          revision: 7,
          message: {
            id: 'msg_attach',
            type: 'assistant',
            time: { created: 1 },
            content: [
              {
                type: 'tool',
                id: 'call_attach',
                name: 'browser',
                state: { status: 'completed', input: {}, content },
                time: { created: 1, completed: 2 },
              },
            ],
          },
        },
        {
          id: 'msg_attach_000000',
          messageID: 'msg_attach',
          sessionID: 'ses_attach',
          type: 'tool',
          callID: 'call_attach',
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
        } as Part
      );
    expect(
      detailFor([{ type: 'file', uri: 'media:///private/shot.png', mime: 'image/png' }])
    ).toEqual({ kind: 'not_found' });
    for (const uri of ['data:image/png;base64,AQID', 'https://example.com/shot.png']) {
      expect(detailFor([{ type: 'file', uri, mime: 'image/png' }])).toMatchObject({
        kind: 'found',
        revision: 7,
        part: { id: 'msg_attach_000000', type: 'tool' },
      });
    }
  });

  test('does not inspect sibling entries when locating the requested native part', () => {
    const source = {
      version: 'v2' as const,
      session: {
        id: 'ses_reads',
        location: { directory: '/workspace/app' },
        time: { created: 1, updated: 2 },
      },
    };
    let siblingReads = 0;
    const sibling = (index: number) =>
      new Proxy(
        {
          type: 'tool',
          id: `call_${index}`,
          name: 'shell',
          state: {
            status: 'completed',
            input: {},
            content: [{ type: 'text', text: `sibling ${index}` }],
          },
          time: { created: 1, completed: 2 },
        },
        {
          get(target, property, receiver) {
            siblingReads++;
            return Reflect.get(target, property, receiver);
          },
        }
      );
    const content: unknown[] = [];
    for (let index = 0; index < 200; index++) content.push(sibling(index));
    content.splice(100, 0, {
      type: 'tool',
      id: 'call_target',
      name: 'shell',
      state: {
        status: 'completed',
        input: {},
        content: [{ type: 'text', text: 'target output' }],
      },
      time: { created: 1, completed: 2 },
    });
    const parse = jest.spyOn(kilo2MessageSchema, 'safeParse');
    try {
      const detail = readToolPartDetail(
        {
          kind: 'found',
          source,
          revision: 3,
          message: {
            id: 'msg_reads',
            type: 'assistant',
            time: { created: 1 },
            content,
          },
        },
        {
          id: 'msg_reads_000100',
          messageID: 'msg_reads',
          sessionID: 'ses_reads',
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
        } as Part
      );
      expect(detail).toMatchObject({
        kind: 'found',
        part: { id: 'msg_reads_000100', state: { output: 'target output' } },
      });
      expect(siblingReads).toBe(0);
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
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
