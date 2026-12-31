import { type ToolPart } from '@kilocode/cloud-agent-sdk';
import { describe, expect, it } from 'vitest';

import { toolPartInput, withToolPartInput } from './tool-part-input';

function makePart(input: unknown): ToolPart {
  return {
    id: 'tool-1',
    sessionID: 'session-1',
    messageID: 'message-1',
    type: 'tool',
    callID: 'call-1',
    tool: 'bash',
    state: { status: 'running', input, time: { start: 0 } },
  } as unknown as ToolPart;
}

describe('toolPartInput', () => {
  it('returns the original plain record reference without enumerating keys or reading fields', () => {
    const target = { command: 'ls', timeout: 1000 };
    const traps = { ownKeys: 0, get: 0, getOwnPropertyDescriptor: 0, has: 0 };
    const input = new Proxy(target, {
      ownKeys(resolved) {
        traps.ownKeys += 1;
        return Reflect.ownKeys(resolved);
      },
      get(resolved, key, receiver) {
        traps.get += 1;
        return Reflect.get(resolved, key, receiver);
      },
      getOwnPropertyDescriptor(resolved, key) {
        traps.getOwnPropertyDescriptor += 1;
        return Reflect.getOwnPropertyDescriptor(resolved, key);
      },
      has(resolved, key) {
        traps.has += 1;
        return Reflect.has(resolved, key);
      },
    });

    const part = makePart(input);

    expect(toolPartInput(part)).toBe(input);
    expect(traps).toEqual({ ownKeys: 0, get: 0, getOwnPropertyDescriptor: 0, has: 0 });
  });

  it('returns the original null-prototype record reference', () => {
    const input = Object.assign(Object.create(null) as Record<string, unknown>, { command: 'ls' });
    const part = makePart(input);

    expect(toolPartInput(part)).toBe(input);
  });

  it('returns the shared empty object for missing and non-record inputs', () => {
    const invalidInputs: unknown[] = [
      undefined,
      null,
      0,
      'command',
      true,
      1n,
      [],
      ['ls'],
      () => 'ls',
      new Date(0),
      new Map(),
      new (class ToolInput {
        command = 'ls';
      })(),
    ];

    const empty = toolPartInput(makePart(undefined));
    expect(empty).toEqual({});

    for (const input of invalidInputs) {
      const result = toolPartInput(makePart(input));
      expect(result).toBe(empty);
      expect(result).not.toBe(input);
    }
  });
});

describe('withToolPartInput', () => {
  it('returns the same part when the input is already a record', () => {
    const input = { command: 'ls' };
    const part = makePart(input);

    expect(withToolPartInput(part)).toBe(part);
  });

  it('returns a shallow copy with the shared empty input when the input is invalid', () => {
    const part = makePart(['ls']);
    const empty = toolPartInput(makePart(undefined));
    const result = withToolPartInput(part);

    expect(result).not.toBe(part);
    expect(result.state).not.toBe(part.state);
    expect(result.state.input).toBe(empty);
    expect(result).toEqual({ ...part, state: { ...part.state, input: empty } });
    expect(part.state.input).toEqual(['ls']);
  });
});
