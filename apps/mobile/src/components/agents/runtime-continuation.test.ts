import { type Part } from '@kilocode/cloud-agent-sdk';
import { describe, expect, it } from 'vitest';

import { parseRuntimeContinuation, RUNTIME_CONTINUATION_PROMPTS } from './runtime-continuation';

function textPart(text: string, options: { synthetic?: boolean; ignored?: boolean } = {}): Part {
  return {
    id: 'part-text',
    sessionID: 'ses_1',
    messageID: 'msg_1',
    type: 'text',
    text,
    ...(options.synthetic === true ? { synthetic: true } : {}),
    ...(options.ignored === true ? { ignored: true } : {}),
  };
}

describe('parseRuntimeContinuation', () => {
  it.each([
    ['interrupted', RUNTIME_CONTINUATION_PROMPTS.interrupted],
    ['restarted', RUNTIME_CONTINUATION_PROMPTS.restarted],
    ['output-limit', RUNTIME_CONTINUATION_PROMPTS['output-limit']],
  ] as const)('matches the exact %s synthetic prompt', (reason, text) => {
    expect(parseRuntimeContinuation([textPart(text, { synthetic: true })])).toEqual({
      reason,
      text,
    });
  });

  it('ignores surrounding whitespace on the synthetic prompt', () => {
    const text = RUNTIME_CONTINUATION_PROMPTS.restarted;
    expect(parseRuntimeContinuation([textPart(`  ${text}\n`, { synthetic: true })])).toEqual({
      reason: 'restarted',
      text,
    });
  });

  it('keeps a typed prompt matching a continuation string as user text', () => {
    expect(
      parseRuntimeContinuation([textPart(RUNTIME_CONTINUATION_PROMPTS.interrupted)])
    ).toBeNull();
  });

  it('rejects a synthetic prompt when another visible part is present', () => {
    expect(
      parseRuntimeContinuation([
        textPart(RUNTIME_CONTINUATION_PROMPTS.interrupted, { synthetic: true }),
        textPart('extra', { synthetic: true }),
      ])
    ).toBeNull();
  });

  it('ignores ignored parts when checking the single visible part', () => {
    expect(
      parseRuntimeContinuation([
        textPart(RUNTIME_CONTINUATION_PROMPTS.interrupted, { synthetic: true }),
        textPart('ignored helper', { ignored: true }),
      ])
    ).toEqual({
      reason: 'interrupted',
      text: RUNTIME_CONTINUATION_PROMPTS.interrupted,
    });
  });

  it('rejects a non-text synthetic part and near-matching prompts', () => {
    expect(
      parseRuntimeContinuation([
        {
          id: 'part-reasoning',
          sessionID: 'ses_1',
          messageID: 'msg_1',
          type: 'reasoning',
          text: RUNTIME_CONTINUATION_PROMPTS.interrupted,
          time: { start: 0 },
        },
      ])
    ).toBeNull();
    expect(
      parseRuntimeContinuation([
        textPart(`${RUNTIME_CONTINUATION_PROMPTS.interrupted} Please.`, { synthetic: true }),
      ])
    ).toBeNull();
  });
});
