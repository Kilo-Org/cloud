import { describe, expect, it } from 'vitest';

import {
  CHILD_SESSION_CALLBACK_DATA_NOTICE,
  CHILD_SESSION_CALLBACK_INTRO,
  ChildSessionCallbackPayloadSchema,
  formatChildQuestionCallbackMetadataPrompt,
  formatChildSessionCallbackMetadataPrompt,
  formatChildSessionCallbackPrompt,
  parseChildSessionCallbackPrompt,
  stripChildCallbackFreeText,
  type ChildSessionCallbackPayload,
} from './cloud-agent-child-callback';

const PREFIX = `${CHILD_SESSION_CALLBACK_INTRO}\n${CHILD_SESSION_CALLBACK_DATA_NOTICE}\n`;

const payload: ChildSessionCallbackPayload = {
  version: 1,
  cloudAgentSessionId: 'ses_shared_callback',
  status: 'completed',
  result: 'Child result',
};

describe('cloud-agent child session callback contract', () => {
  it('round trips payloads without a failure object', () => {
    const prompt = formatChildSessionCallbackPrompt(payload);

    expect(prompt.startsWith(PREFIX)).toBe(true);
    expect(parseChildSessionCallbackPrompt(prompt)).toEqual(payload);
  });

  it('accepts legacy payloads without a version field or failure object', () => {
    const { version: _version, ...legacy } = payload;
    expect(ChildSessionCallbackPayloadSchema.parse(legacy)).toEqual(payload);
    expect(parseChildSessionCallbackPrompt(`${PREFIX}${JSON.stringify(legacy)}`)).toEqual(payload);
  });

  it('drops an unrecognized failure object without discarding the callback', () => {
    const prompt = `${PREFIX}${JSON.stringify({
      ...payload,
      failure: { unknown: 'field' },
    })}`;

    const parsed = parseChildSessionCallbackPrompt(prompt);
    expect(parsed).toMatchObject({
      cloudAgentSessionId: payload.cloudAgentSessionId,
      result: 'Child result',
    });
    expect(parsed?.failure).toBeUndefined();
  });

  it('strips child-authored text while preserving server-owned failure fields', () => {
    const detailed: ChildSessionCallbackPayload = {
      ...payload,
      status: 'failed',
      errorMessage: 'Child error',
      branch: 'child/branch',
      failure: {
        code: 'assistant_error',
        stage: 'agent_activity',
        message: 'Provider message',
        assistantReason: 'rate_limited',
        providerOwnership: 'managed',
      },
      resultTruncated: true,
    };

    const stripped = stripChildCallbackFreeText(detailed);
    expect(stripped).not.toHaveProperty('errorMessage');
    expect(stripped).not.toHaveProperty('branch');
    expect(stripped).not.toHaveProperty('failure.message');
    expect(stripped).toMatchObject({
      cloudAgentSessionId: payload.cloudAgentSessionId,
      status: 'failed',
      resultTruncated: true,
      failure: {
        code: 'assistant_error',
        stage: 'agent_activity',
        assistantReason: 'rate_limited',
        providerOwnership: 'managed',
      },
    });

    const prompt = formatChildSessionCallbackMetadataPrompt(detailed);
    expect(prompt).not.toContain('Child result');
    expect(prompt).not.toContain('Child error');
    expect(prompt).not.toContain('Provider message');
    expect(parseChildSessionCallbackPrompt(prompt)).toEqual(stripped);
  });

  it('omits a failure object that has no server-owned fields', () => {
    const stripped = stripChildCallbackFreeText({
      ...payload,
      failure: { message: 'Only free text' },
    });

    expect(stripped).not.toHaveProperty('failure');
  });

  it('emits only the child session id for question metadata prompts', () => {
    const prompt = formatChildQuestionCallbackMetadataPrompt({
      cloudAgentSessionId: payload.cloudAgentSessionId,
      question: {
        id: 'question-1',
        questions: [{ question: 'Child question text', options: [] }],
      },
    });

    expect(prompt).not.toContain('question-1');
    expect(prompt).not.toContain('Child question text');
    expect(JSON.parse(prompt.split('\n')[1] ?? '')).toEqual({
      cloudAgentSessionId: payload.cloudAgentSessionId,
    });
  });
});
