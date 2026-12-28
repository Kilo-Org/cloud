import { type ToolPart } from '@kilocode/cloud-agent-sdk';
import { describe, expect, it } from 'vitest';

import { deriveToolDetailView, shouldRetryToolDetail } from './tool-part-detail-state';

const marker = { version: 1, revision: 5, omitted: ['output'], omittedCount: 1, omittedBytes: 9 };

function tool(output: string, cloudDetail?: unknown): ToolPart {
  const part: ToolPart & { cloudDetail?: unknown } = {
    id: 'prt_1',
    messageID: 'msg_1',
    sessionID: 'ses_root',
    type: 'tool',
    callID: 'call_1',
    tool: 'bash',
    state: {
      status: 'completed',
      input: { command: 'cat big.log' },
      output,
      title: 'cat big.log',
      metadata: {},
      time: { start: 1, end: 2 },
    },
    ...(cloudDetail === undefined ? {} : { cloudDetail }),
  };
  return part;
}

const preview = tool('preview', marker);

function view(
  query: Parameters<typeof deriveToolDetailView>[0]['query'],
  requested = true,
  scoped = true
) {
  return deriveToolDetailView({ preview, revision: 5, requested, scoped, query });
}

const success = (data: unknown) => view({ status: 'success', data, error: null });

describe('deriveToolDetailView', () => {
  it('keeps the preview until the sheet requests details, then shows loading', () => {
    expect(view({ status: 'pending', data: undefined, error: null }, false)).toEqual({
      part: preview,
      state: { status: 'idle' },
    });
    expect(view({ status: 'pending', data: undefined, error: null })).toEqual({
      part: preview,
      state: { status: 'loading' },
    });
  });

  it('accepts only a complete part at the marker revision or newer', () => {
    const complete = tool('complete');
    const wire = (revision: number) => ({
      kind: 'found',
      source: { version: 'v1' },
      revision,
      part: complete,
    });
    expect(success(wire(5))).toEqual({ part: complete, state: { status: 'complete' } });
    expect(success(wire(6))).toEqual({ part: complete, state: { status: 'complete' } });
    expect(success(wire(4))).toEqual({ part: preview, state: { status: 'unavailable' } });
  });

  it('rejects a response that still carries a preview marker', () => {
    expect(
      success({
        kind: 'found',
        source: { version: 'v1' },
        revision: 5,
        part: tool('complete', marker),
      })
    ).toEqual({ part: preview, state: { status: 'unavailable' } });
  });

  it('reports absence and size limits without replacing the preview', () => {
    expect(success({ kind: 'not_found' })).toEqual({
      part: preview,
      state: { status: 'unavailable' },
    });
    expect(success({ kind: 'too_large', bytes: 9 })).toEqual({
      part: preview,
      state: { status: 'too_large' },
    });
    expect(success({ kind: 'surprise' }).state).toEqual({ status: 'error' });
  });

  it('maps terminal access errors to unavailable and transient errors to error', () => {
    for (const error of [
      { data: { code: 'UNAUTHORIZED' } },
      { data: { code: 'FORBIDDEN' } },
      { data: { code: 'NOT_FOUND' } },
      { data: { httpStatus: 403 } },
      { shape: { data: { httpStatus: 404 } } },
    ]) {
      expect(view({ status: 'error', data: undefined, error }).state).toEqual({
        status: 'unavailable',
      });
    }
    expect(
      view({ status: 'error', data: undefined, error: { data: { httpStatus: 503 } } }).state
    ).toEqual({ status: 'error' });
    expect(view({ status: 'error', data: undefined, error: new Error('offline') }).state).toEqual({
      status: 'error',
    });
  });

  it('never reads without a personal workspace scope', () => {
    expect(
      deriveToolDetailView({
        preview,
        revision: 5,
        requested: true,
        scoped: false,
        query: { status: 'pending', data: undefined, error: null },
      })
    ).toEqual({ part: preview, state: { status: 'unavailable' } });
  });
});

describe('shouldRetryToolDetail', () => {
  it('retries a transient failure at most once', () => {
    expect(shouldRetryToolDetail(0, { data: { httpStatus: 503 } })).toBe(true);
    expect(shouldRetryToolDetail(0, new Error('network'))).toBe(true);
    expect(shouldRetryToolDetail(0, { shape: { data: { httpStatus: 500 } } })).toBe(true);
    expect(shouldRetryToolDetail(1, { data: { httpStatus: 503 } })).toBe(false);
  });

  it('never retries terminal access or client failures', () => {
    expect(shouldRetryToolDetail(0, { data: { code: 'NOT_FOUND' } })).toBe(false);
    expect(shouldRetryToolDetail(0, { data: { code: 'FORBIDDEN' } })).toBe(false);
    expect(shouldRetryToolDetail(0, { data: { code: 'UNAUTHORIZED' } })).toBe(false);
    expect(shouldRetryToolDetail(0, { data: { httpStatus: 400 } })).toBe(false);
    expect(shouldRetryToolDetail(0, { shape: { data: { httpStatus: 403 } } })).toBe(false);
  });
});
