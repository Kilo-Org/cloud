import { describe, expect, it } from 'vitest';
import { MAX_SEARCH_LIMIT, MAX_SEARCH_QUERY_LENGTH } from './search';
import {
  callArgsSchema,
  initializeParamsSchema,
  jsonRpcEnvelopeSchema,
  MAX_FEEDBACK_PATH_LENGTH,
  MAX_FEEDBACK_TEXT_LENGTH,
  MAX_FEEDBACK_TOOL_LENGTH,
  searchArgsSchema,
  sendFeedbackArgsSchema,
  submitOtpArgsSchema,
  toolsCallParamsSchema,
} from './schemas';

describe('jsonRpcEnvelopeSchema', () => {
  it('accepts a typical request with a string id', () => {
    const parsed = jsonRpcEnvelopeSchema.safeParse({
      jsonrpc: '2.0',
      id: 'abc',
      method: 'tools/list',
      params: {},
    });
    expect(parsed.success).toBe(true);
  });

  it('accepts an integer id and a missing id (notification), and rejects null/float id or non-2.0 jsonrpc', () => {
    expect(jsonRpcEnvelopeSchema.safeParse({ jsonrpc: '2.0', id: 7, method: 'ping' }).success).toBe(
      true
    );
    expect(
      jsonRpcEnvelopeSchema.safeParse({ jsonrpc: '2.0', method: 'notifications/initialized' })
        .success
    ).toBe(true);
    expect(
      jsonRpcEnvelopeSchema.safeParse({ jsonrpc: '2.0', id: null, method: 'ping' }).success
    ).toBe(false);
    expect(
      jsonRpcEnvelopeSchema.safeParse({ jsonrpc: '2.0', id: 1.5, method: 'ping' }).success
    ).toBe(false);
    expect(jsonRpcEnvelopeSchema.safeParse({ id: 7, method: 'ping' }).success).toBe(false);
    expect(jsonRpcEnvelopeSchema.safeParse({ jsonrpc: '1.0', id: 7, method: 'ping' }).success).toBe(
      false
    );
  });

  it('keeps unknown top-level fields', () => {
    const parsed = jsonRpcEnvelopeSchema.safeParse({
      jsonrpc: '2.0',
      id: 1,
      method: 'ping',
      extra: true,
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data['extra']).toBe(true);
  });

  it('rejects a batch (array) request', () => {
    expect(jsonRpcEnvelopeSchema.safeParse([{ method: 'ping' }]).success).toBe(false);
  });

  it('rejects null and non-objects', () => {
    expect(jsonRpcEnvelopeSchema.safeParse(null).success).toBe(false);
    expect(jsonRpcEnvelopeSchema.safeParse('ping').success).toBe(false);
  });

  it('rejects a missing, empty, whitespace-only, or non-string method', () => {
    expect(jsonRpcEnvelopeSchema.safeParse({}).success).toBe(false);
    expect(jsonRpcEnvelopeSchema.safeParse({ method: '' }).success).toBe(false);
    expect(jsonRpcEnvelopeSchema.safeParse({ method: '   ' }).success).toBe(false);
    expect(jsonRpcEnvelopeSchema.safeParse({ method: 42 }).success).toBe(false);
  });

  it('rejects an id that is an object or boolean', () => {
    expect(jsonRpcEnvelopeSchema.safeParse({ method: 'ping', id: {} }).success).toBe(false);
    expect(jsonRpcEnvelopeSchema.safeParse({ method: 'ping', id: true }).success).toBe(false);
  });
});

describe('initializeParamsSchema', () => {
  it('accepts empty params and the read fields', () => {
    expect(initializeParamsSchema.safeParse({}).success).toBe(true);
    expect(
      initializeParamsSchema.safeParse({
        protocolVersion: '2025-06-18',
        capabilities: { roots: {} },
        clientInfo: { name: 'claude-ai', version: '0.1.0' },
      }).success
    ).toBe(true);
  });

  it('rejects non-string protocolVersion and non-string clientInfo.name', () => {
    expect(initializeParamsSchema.safeParse({ protocolVersion: 2025 }).success).toBe(false);
    expect(initializeParamsSchema.safeParse({ clientInfo: { name: 1 } }).success).toBe(false);
  });

  it('rejects a non-object params value', () => {
    expect(initializeParamsSchema.safeParse('init').success).toBe(false);
    expect(initializeParamsSchema.safeParse([]).success).toBe(false);
  });
});

describe('toolsCallParamsSchema', () => {
  it('accepts a non-empty name with and without an arguments object', () => {
    expect(toolsCallParamsSchema.safeParse({ name: 'search' }).success).toBe(true);
    expect(
      toolsCallParamsSchema.safeParse({ name: 'call', arguments: { path: 'user.getBalance' } })
        .success
    ).toBe(true);
  });

  it('rejects a missing, empty, or whitespace-only name', () => {
    expect(toolsCallParamsSchema.safeParse({}).success).toBe(false);
    expect(toolsCallParamsSchema.safeParse({ name: '' }).success).toBe(false);
    expect(toolsCallParamsSchema.safeParse({ name: '  ' }).success).toBe(false);
  });

  it('rejects arguments that are not a plain object', () => {
    expect(toolsCallParamsSchema.safeParse({ name: 'search', arguments: [] }).success).toBe(false);
    expect(toolsCallParamsSchema.safeParse({ name: 'search', arguments: null }).success).toBe(
      false
    );
    expect(toolsCallParamsSchema.safeParse({ name: 'search', arguments: 'q' }).success).toBe(false);
  });
});

describe('searchArgsSchema', () => {
  it('accepts a query alone and a bounded integer limit', () => {
    expect(searchArgsSchema.safeParse({ query: 'balance' }).success).toBe(true);
    expect(searchArgsSchema.safeParse({ query: 'balance', limit: 1 }).success).toBe(true);
    expect(searchArgsSchema.safeParse({ query: 'balance', limit: MAX_SEARCH_LIMIT }).success).toBe(
      true
    );
  });

  it('rejects an empty or whitespace-only query', () => {
    expect(searchArgsSchema.safeParse({ query: '' }).success).toBe(false);
    expect(searchArgsSchema.safeParse({ query: '   ' }).success).toBe(false);
    expect(searchArgsSchema.safeParse({}).success).toBe(false);
  });

  it('accepts a query at the maximum length and rejects one character more', () => {
    expect(searchArgsSchema.safeParse({ query: 'q'.repeat(MAX_SEARCH_QUERY_LENGTH) }).success).toBe(
      true
    );
    const over = searchArgsSchema.safeParse({ query: 'q'.repeat(MAX_SEARCH_QUERY_LENGTH + 1) });
    expect(over.success).toBe(false);
    expect(JSON.stringify(over.error?.issues)).toContain(
      `at most ${MAX_SEARCH_QUERY_LENGTH} characters`
    );
  });

  it('measures the bound in code points, matching the published JSON Schema maxLength', () => {
    // An astral character is two UTF-16 code units and one code point; the
    // published `maxLength` counts code points, so the parser must too.
    expect(
      searchArgsSchema.safeParse({ query: '😀'.repeat(MAX_SEARCH_QUERY_LENGTH) }).success
    ).toBe(true);
    expect(
      searchArgsSchema.safeParse({ query: '😀'.repeat(MAX_SEARCH_QUERY_LENGTH + 1) }).success
    ).toBe(false);
  });

  it('rejects a limit outside the range or not an integer', () => {
    expect(searchArgsSchema.safeParse({ query: 'q', limit: 0 }).success).toBe(false);
    expect(searchArgsSchema.safeParse({ query: 'q', limit: MAX_SEARCH_LIMIT + 1 }).success).toBe(
      false
    );
    expect(searchArgsSchema.safeParse({ query: 'q', limit: 2.5 }).success).toBe(false);
    expect(searchArgsSchema.safeParse({ query: 'q', limit: '5' }).success).toBe(false);
  });
});

describe('callArgsSchema', () => {
  it('accepts a path with and without an input value', () => {
    expect(callArgsSchema.safeParse({ path: 'organizations.list' }).success).toBe(true);
    expect(
      callArgsSchema.safeParse({ path: 'organizations.list', input: { query: 'x' } }).success
    ).toBe(true);
  });

  it('rejects an empty or whitespace-only path', () => {
    expect(callArgsSchema.safeParse({ path: '' }).success).toBe(false);
    expect(callArgsSchema.safeParse({ path: '   ' }).success).toBe(false);
    expect(callArgsSchema.safeParse({}).success).toBe(false);
  });

  it('accepts a scalar or array input, because the published schema decides the shape', () => {
    // debug.badInputError publishes `{type: 'string'}`: a record-only argument
    // here would make that row permanently uncallable.
    expect(callArgsSchema.safeParse({ path: 'debug.badInputError', input: 'hello' }).success).toBe(
      true
    );
    expect(callArgsSchema.safeParse({ path: 'x', input: ['a'] }).success).toBe(true);
    expect(callArgsSchema.safeParse({ path: 'x', input: 5 }).success).toBe(true);
    expect(callArgsSchema.safeParse({ path: 'x', input: false }).success).toBe(true);
  });

  it('rejects a null input, which the call path reads as "no input"', () => {
    expect(callArgsSchema.safeParse({ path: 'x', input: null }).success).toBe(false);
  });
});

describe('submitOtpArgsSchema', () => {
  it('accepts a valid 6-digit code, normalizing allowed whitespace', () => {
    expect(submitOtpArgsSchema.safeParse({ request_id: 'req-1', otp: '123456' }).success).toBe(
      true
    );
    for (const otp of [' 123456 ', '123 456']) {
      const parsed = submitOtpArgsSchema.safeParse({ request_id: 'req-1', otp });
      expect(parsed.success, otp).toBe(true);
      expect(parsed.data?.otp).toBe('123456');
    }
  });

  it('rejects a missing, empty or whitespace-only request_id', () => {
    expect(submitOtpArgsSchema.safeParse({ request_id: '', otp: '123456' }).success).toBe(false);
    expect(submitOtpArgsSchema.safeParse({ request_id: '   ', otp: '123456' }).success).toBe(false);
    expect(submitOtpArgsSchema.safeParse({ otp: '123456' }).success).toBe(false);
  });

  it('rejects malformed codes before they reach verification', () => {
    expect(submitOtpArgsSchema.safeParse({ request_id: 'req-1' }).success).toBe(false);
    for (const otp of [
      '',
      '   ',
      '12345',
      '1234567',
      'abcdef',
      '123 4 56',
      '-123456',
      '1'.repeat(16),
      '1'.repeat(17),
    ]) {
      const parsed = submitOtpArgsSchema.safeParse({ request_id: 'req-1', otp });
      expect(parsed.success, otp).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues[0]?.message).toBe('otp must be a 6-digit code');
        expect(parsed.error.issues[0]?.path).toEqual(['otp']);
        if (otp.length > 0) {
          expect(JSON.stringify(parsed.error.issues)).not.toContain(otp);
        }
      }
    }
  });

  it('is strict: a submit that carries a path or an input is refused, so the payload cannot change', () => {
    expect(
      submitOtpArgsSchema.safeParse({ request_id: 'req-1', otp: '123456', path: 'admin.x' }).success
    ).toBe(false);
    expect(
      submitOtpArgsSchema.safeParse({ request_id: 'req-1', otp: '123456', input: {} }).success
    ).toBe(false);
  });
});

describe('sendFeedbackArgsSchema', () => {
  it('accepts feedback_text alone or with optional category, tool, and path', () => {
    expect(
      sendFeedbackArgsSchema.safeParse({ feedback_text: 'Search missed credits' }).success
    ).toBe(true);
    expect(
      sendFeedbackArgsSchema.safeParse({
        feedback_text: 'Schema rejects valid input',
        category: 'schema_issue',
        tool: 'call',
        path: 'organizations.list',
      }).success
    ).toBe(true);
  });

  it('rejects missing, blank, or over-long feedback_text', () => {
    expect(sendFeedbackArgsSchema.safeParse({}).success).toBe(false);
    expect(sendFeedbackArgsSchema.safeParse({ feedback_text: '   ' }).success).toBe(false);
    expect(
      sendFeedbackArgsSchema.safeParse({
        feedback_text: 'x'.repeat(MAX_FEEDBACK_TEXT_LENGTH + 1),
      }).success
    ).toBe(false);
    expect(
      sendFeedbackArgsSchema.safeParse({
        feedback_text: '😀'.repeat(MAX_FEEDBACK_TEXT_LENGTH),
      }).success
    ).toBe(true);
  });

  it('rejects an unknown category or blank optional strings', () => {
    expect(
      sendFeedbackArgsSchema.safeParse({ feedback_text: 'hi', category: 'not_a_category' }).success
    ).toBe(false);
    expect(sendFeedbackArgsSchema.safeParse({ feedback_text: 'hi', tool: '   ' }).success).toBe(
      false
    );
    expect(sendFeedbackArgsSchema.safeParse({ feedback_text: 'hi', path: '' }).success).toBe(false);
  });

  it('enforces the shared tool and path length limits at the boundary', () => {
    expect(MAX_FEEDBACK_TOOL_LENGTH).toBe(128);
    expect(MAX_FEEDBACK_PATH_LENGTH).toBe(256);
    expect(
      sendFeedbackArgsSchema.safeParse({
        feedback_text: 'hi',
        tool: 'x'.repeat(MAX_FEEDBACK_TOOL_LENGTH),
        path: 'x'.repeat(MAX_FEEDBACK_PATH_LENGTH),
      }).success
    ).toBe(true);
    expect(
      sendFeedbackArgsSchema.safeParse({
        feedback_text: 'hi',
        tool: '😀'.repeat(MAX_FEEDBACK_TOOL_LENGTH),
      }).success
    ).toBe(true);
    expect(
      sendFeedbackArgsSchema.safeParse({
        feedback_text: 'hi',
        tool: 'x'.repeat(MAX_FEEDBACK_TOOL_LENGTH + 1),
      }).success
    ).toBe(false);
    expect(
      sendFeedbackArgsSchema.safeParse({
        feedback_text: 'hi',
        path: 'x'.repeat(MAX_FEEDBACK_PATH_LENGTH + 1),
      }).success
    ).toBe(false);
  });
});
