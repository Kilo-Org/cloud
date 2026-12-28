import { type ReasoningPart, type TextPart, type ToolPart } from '@kilocode/cloud-agent-sdk';
import { describe, expect, it } from 'vitest';

import { i18n } from '@/i18n';

import {
  computeBlockingAskStatus,
  computeMessageStatus,
  computeStatus,
  SNAPSHOT_PROGRESS_STATUS,
} from './compute-status';

function makeTextPart(text: string, synthetic?: boolean): TextPart {
  const part: TextPart = {
    id: 't1',
    sessionID: 's1',
    messageID: 'm1',
    type: 'text',
    text,
    time: { start: 1, end: 2 },
  };
  if (synthetic !== undefined) {
    part.synthetic = synthetic;
  }
  return part;
}

function makeReasoningPart(): ReasoningPart {
  return {
    id: 'r1',
    sessionID: 's1',
    messageID: 'm1',
    type: 'reasoning',
    text: 'thinking',
    time: { start: 1, end: 2 },
  };
}

function makeToolPart(tool: string): ToolPart {
  return {
    id: 'tool1',
    sessionID: 's1',
    messageID: 'm1',
    type: 'tool',
    callID: 'c1',
    tool,
    state: {
      status: 'running',
      input: {},
      time: { start: 1 },
    },
  };
}

describe('computeStatus', () => {
  it('maps snapshot-progress text parts to SNAPSHOT_PROGRESS_STATUS', () => {
    const part = makeTextPart('⠋ Initializing snapshot…', true);
    expect(computeStatus(part)).toBe(SNAPSHOT_PROGRESS_STATUS);
    expect(SNAPSHOT_PROGRESS_STATUS).toBe('Initializing snapshot…');
  });

  it('maps plain text parts to Writing response', () => {
    expect(computeStatus(makeTextPart('Hello'))).toBe('Writing response');
  });

  it('maps reasoning parts to Thinking', () => {
    expect(computeStatus(makeReasoningPart())).toBe('Thinking');
  });

  it('maps known tool parts via the shared tool activity classifier', () => {
    expect(computeStatus(makeToolPart('bash'))).toBe('Running commands');
    expect(computeStatus(makeToolPart('read'))).toBe('Exploring');
  });

  it('maps the skill tool to the localized loading-skill label', () => {
    expect(computeStatus(makeToolPart('skill'))).toBe(i18n.t('agentChat.toolCard.toolSkill'));
    expect(computeStatus(makeToolPart('skill'))).not.toBe('Considering next steps');
  });

  it('maps unknown tools, including inherited names, to Considering next steps', () => {
    expect(computeStatus(makeToolPart('unknown-tool'))).toBe('Considering next steps');
    expect(computeStatus(makeToolPart('toString'))).toBe('Considering next steps');
  });
});

describe('computeMessageStatus', () => {
  it('reads Thinking while the reasoning part streams behind an empty text placeholder', () => {
    // opencode creates the response text part before any token arrives; its id
    // sorts after the reasoning part, which used to mask the Thinking label.
    expect(computeMessageStatus([makeReasoningPart(), makeTextPart('')])).toBe('Thinking');
  });

  it('reads Writing response once the text part has content', () => {
    expect(computeMessageStatus([makeReasoningPart(), makeTextPart('Hello')])).toBe(
      'Writing response'
    );
  });

  it('falls back to Considering next steps when only empty placeholders exist', () => {
    expect(computeMessageStatus([makeTextPart('')])).toBe('Considering next steps');
    expect(computeMessageStatus([])).toBe('Considering next steps');
  });
});

describe('computeBlockingAskStatus', () => {
  it('names the wait for a permission ask instead of the blocked tool activity', () => {
    // The ask holds the transcript at the blocked tool part, so the activity
    // label would claim a command that has not started.
    expect(computeStatus(makeToolPart('bash'))).toBe('Running commands');
    expect(computeBlockingAskStatus('permission')).toBe('Waiting for permission');
  });

  it('names the pending question', () => {
    expect(computeBlockingAskStatus('question')).toBe('Asking a question');
  });
});
