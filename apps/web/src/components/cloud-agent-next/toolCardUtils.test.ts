import type { ToolPart } from './types';
import { getDirectoryName, getToolActivity, getToolArguments } from './toolCardUtils';

function toolPart(tool: string, input: Record<string, unknown>): ToolPart {
  return {
    id: 'part-1',
    sessionID: 'ses-1',
    messageID: 'msg-1',
    type: 'tool',
    callID: 'call-1',
    tool,
    state: {
      status: 'running',
      input,
      time: { start: 0 },
    },
  };
}

describe('getToolActivity', () => {
  it('normalizes and truncates short commands', () => {
    expect(getToolActivity(toolPart('bash', { command: '  echo   hello  ' }))).toBe(
      'bash: echo hello'
    );
  });

  it('truncates normalized previews longer than 200 characters', () => {
    const command = 'a'.repeat(250);
    expect(getToolActivity(toolPart('bash', { command }))).toBe(`bash: ${'a'.repeat(197)}...`);
  });

  it('only scans a bounded prefix for whitespace normalization', () => {
    const command = `a${' '.repeat(10_000)}z`;
    expect(getToolActivity(toolPart('bash', { command }))).toBe('bash: a');
  });

  it('does not let leading whitespace push meaningful text out of the prefix', () => {
    const command = `   ${'b'.repeat(250)}`;
    expect(getToolActivity(toolPart('bash', { command }))).toBe(`bash: ${'b'.repeat(197)}...`);
  });
});

describe('getToolArguments', () => {
  it('returns the MCP arguments object without enumerating its keys', () => {
    const args = { path: '/tmp/file' };
    const proxy = new Proxy(args, {
      ownKeys() {
        throw new Error('ownKeys should not be called');
      },
    });

    expect(getToolArguments(toolPart('mcp', { arguments: proxy }))).toBe(proxy);
  });

  it('rejects non-object MCP arguments', () => {
    expect(getToolArguments(toolPart('mcp', { arguments: ['a'] }))).toBeUndefined();
    expect(getToolArguments(toolPart('mcp', { arguments: null }))).toBeUndefined();
    expect(getToolArguments(toolPart('mcp', { arguments: 'text' }))).toBeUndefined();
  });

  it('returns non-MCP input unchanged', () => {
    const input = { command: 'pwd' };
    expect(getToolArguments(toolPart('bash', input))).toBe(input);
  });
});

describe('getDirectoryName', () => {
  it('preserves empty, slash-only, trailing-slash, and bare path behavior', () => {
    expect(getDirectoryName('')).toBe('.');
    expect(getDirectoryName('///')).toBe('///');
    expect(getDirectoryName('a/b///')).toBe('b');
    expect(getDirectoryName('bare')).toBe('bare');
    expect(getDirectoryName('a/b/c')).toBe('c');
  });

  it('handles long interior slash runs without regex backtracking', () => {
    const path = `dir${'/'.repeat(50_000)}file`;
    let result = 'not-run';
    const exec = jest.spyOn(RegExp.prototype, 'exec').mockImplementation(() => {
      throw new Error('getDirectoryName should not use regex matching');
    });
    try {
      result = getDirectoryName(path);
    } finally {
      exec.mockRestore();
    }
    expect(result).toBe('file');
  });
});
