import { type ToolPart } from '@kilocode/cloud-agent-sdk';
import { describe, expect, it } from 'vitest';

import { toolInputFields } from './tool-input-fields';

const FIELD_KEYS = [
  'filePath',
  'path',
  'offset',
  'limit',
  'command',
  'description',
  'pattern',
  'include',
  'patchText',
  'query',
  'url',
  'prompt',
  'suggest',
  'oldString',
  'newString',
  'content',
] as const;

function makePart(input: unknown): ToolPart {
  return {
    id: 'part-1',
    sessionID: 'session-1',
    messageID: 'message-1',
    type: 'tool',
    callID: 'call-1',
    tool: 'read',
    state: {
      status: 'completed',
      input,
      output: '',
      title: '',
      metadata: {},
      time: { start: 0, end: 1 },
    },
  } as unknown as ToolPart;
}

describe('toolInputFields', () => {
  it('projects every valid field and excludes unknown input keys', () => {
    const input = {
      filePath: '/a.txt',
      path: '/b.txt',
      offset: 10,
      limit: 20,
      command: 'echo hi',
      description: 'desc',
      pattern: 'foo.*',
      include: '*.ts',
      patchText: '*** Begin Patch',
      query: 'search',
      url: 'https://example.com',
      prompt: 'prompt',
      suggest: 'suggestion',
      oldString: 'old',
      newString: 'new',
      content: 'body',
      unexpected: 'ignored',
    };

    const fields = toolInputFields(makePart(input));

    expect(Object.keys(fields)).toEqual(FIELD_KEYS);
    expect(fields).toEqual({
      filePath: input.filePath,
      path: input.path,
      offset: input.offset,
      limit: input.limit,
      command: input.command,
      description: input.description,
      pattern: input.pattern,
      include: input.include,
      patchText: input.patchText,
      query: input.query,
      url: input.url,
      prompt: input.prompt,
      suggest: input.suggest,
      oldString: input.oldString,
      newString: input.newString,
      content: input.content,
    });
    expect('unexpected' in fields).toBe(false);
  });

  it('falls back to undefined for wrong-typed fields without dropping valid siblings', () => {
    const fields = toolInputFields(
      makePart({
        filePath: 42,
        path: { nested: '/a.txt' },
        offset: '10',
        limit: true,
        command: null,
        description: ['desc'],
        pattern: { value: 'foo' },
        include: ['/include'],
        patchText: 0,
        query: null,
        url: 12.5,
        prompt: false,
        suggest: {},
        oldString: 'kept-old',
        newString: 7,
        content: 'kept-content',
      })
    );

    expect(fields).toEqual({
      filePath: undefined,
      path: undefined,
      offset: undefined,
      limit: undefined,
      command: undefined,
      description: undefined,
      pattern: undefined,
      include: undefined,
      patchText: undefined,
      query: undefined,
      url: undefined,
      prompt: undefined,
      suggest: undefined,
      oldString: 'kept-old',
      newString: undefined,
      content: 'kept-content',
    });
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    'excludes non-finite numeric fields (%p) while preserving valid siblings',
    nonFinite => {
      const fields = toolInputFields(
        makePart({
          filePath: '/a.txt',
          offset: nonFinite,
          limit: 5,
        })
      );

      expect(fields.offset).toBeUndefined();
      expect(fields.limit).toBe(5);
      expect(fields.filePath).toBe('/a.txt');
    }
  );

  it.each([null, 'not-an-object', 42, true, ['/a.txt']])(
    'returns all fields as undefined for non-object input %p',
    input => {
      const fields = toolInputFields(makePart(input));

      expect(Object.keys(fields)).toEqual(FIELD_KEYS);
      expect(Object.values(fields)).toEqual(FIELD_KEYS.map(() => undefined));
    }
  );

  it('returns all fields as undefined when state.input is missing', () => {
    const part = makePart(undefined);
    const state = { ...part.state } as unknown as Record<string, unknown>;
    delete state.input;
    const missingInputPart = { ...part, state } as unknown as ToolPart;

    const fields = toolInputFields(missingInputPart);

    expect(Object.keys(fields)).toEqual(FIELD_KEYS);
    expect(Object.values(fields)).toEqual(FIELD_KEYS.map(() => undefined));
  });

  it('reads each known field directly without enumerating the input record', () => {
    const reads: string[] = [];
    let enumerationReads = 0;
    const input = new Proxy(
      {
        filePath: '/a.txt',
        offset: 3,
        unexpected: 'ignored',
      },
      {
        get(target, property, receiver) {
          if (typeof property === 'string') {
            reads.push(property);
          }
          return Reflect.get(target, property, receiver);
        },
        ownKeys(target) {
          enumerationReads += 1;
          return Reflect.ownKeys(target);
        },
        getOwnPropertyDescriptor(target, property) {
          enumerationReads += 1;
          return Reflect.getOwnPropertyDescriptor(target, property);
        },
      }
    );

    const fields = toolInputFields(makePart(input));

    expect(fields.filePath).toBe('/a.txt');
    expect(fields.offset).toBe(3);
    expect(reads).toEqual(FIELD_KEYS);
    expect(enumerationReads).toBe(0);
  });
});
