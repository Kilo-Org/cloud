import type { ToolPart } from './types';
import { getToolActivity, getToolArguments } from './toolCardUtils';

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
