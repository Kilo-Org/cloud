import { describe, expect, it } from 'vitest';
import {
  CHILD_SESSION_CALLBACK_DATA_NOTICE,
  CHILD_SESSION_CALLBACK_INTRO,
  formatChildQuestionCallbackMetadataPrompt,
  formatChildSessionCallbackMetadataPrompt,
  formatChildSessionCallbackPrompt,
  parseChildSessionCallbackPrompt,
  stripChildCallbackFreeText,
  type ChildSessionCallbackPayload,
} from './cloud-agent-child-callback';

const payload: ChildSessionCallbackPayload = {
  version: 1,
  cloudAgentSessionId: 'workspace_2e43e20d-cd4a-4779-b715-d218cffa8f6b',
  kiloSessionId: 'ses_e5c884bceffff2tD0tPYMXMdbi',
  messageId: 'msg_1a37a0bcd000D1kD5ytWNBYC9D',
  status: 'completed',
  branch: 'fix/cloud-environment-selection',
  result: 'PR: https://github.com/Kilo-Org/cloud/pull/9723',
};

describe('child session callback prompt', () => {
  it('round trips the structured payload behind a stable prefix', () => {
    const prompt = formatChildSessionCallbackPrompt(payload);

    expect(
      prompt.startsWith(`${CHILD_SESSION_CALLBACK_INTRO}\n${CHILD_SESSION_CALLBACK_DATA_NOTICE}\n`)
    ).toBe(true);
    expect(parseChildSessionCallbackPrompt(prompt)).toEqual(payload);
  });

  it('reads callbacks written before the version field was added', () => {
    const { version: _version, ...legacy } = payload;
    const prompt = `${CHILD_SESSION_CALLBACK_INTRO}\n${CHILD_SESSION_CALLBACK_DATA_NOTICE}\n${JSON.stringify(
      legacy
    )}`;

    expect(parseChildSessionCallbackPrompt(prompt)).toEqual(payload);
  });

  it('rejects unsupported callback statuses', () => {
    const prompt = `${CHILD_SESSION_CALLBACK_INTRO}\n${CHILD_SESSION_CALLBACK_DATA_NOTICE}\n${JSON.stringify(
      { ...payload, status: 'running' }
    )}`;

    expect(parseChildSessionCallbackPrompt(prompt)).toBeNull();
  });

  it('keeps failure details for failed children', () => {
    const failed: ChildSessionCallbackPayload = {
      ...payload,
      status: 'failed',
      errorMessage: 'The command failed',
      failure: { code: 'workspace_setup_failed', subtype: 'setup_command_failed' },
    };

    expect(parseChildSessionCallbackPrompt(formatChildSessionCallbackPrompt(failed))).toEqual(
      failed
    );
  });

  it('rejects ordinary prompts, malformed JSON, and unknown payload fields', () => {
    const unknownField = `${CHILD_SESSION_CALLBACK_INTRO}\n${CHILD_SESSION_CALLBACK_DATA_NOTICE}\n${JSON.stringify(
      { ...payload, unexpected: true }
    )}`;

    expect(parseChildSessionCallbackPrompt('Please inspect this file.')).toBeNull();
    expect(
      parseChildSessionCallbackPrompt(
        `${CHILD_SESSION_CALLBACK_INTRO}\n${CHILD_SESSION_CALLBACK_DATA_NOTICE}\n{`
      )
    ).toBeNull();
    expect(parseChildSessionCallbackPrompt(unknownField)).toBeNull();
    expect(
      parseChildSessionCallbackPrompt(formatChildSessionCallbackPrompt(payload))
    ).not.toBeNull();
  });

  it('omits child-authored free text from metadata prompts', () => {
    const detailed: ChildSessionCallbackPayload = {
      ...payload,
      status: 'failed',
      errorMessage: 'Child failure detail',
      branch: 'child/branch',
      result: 'Child result detail',
      failure: {
        code: 'workspace_setup_failed',
        stage: 'pre_dispatch',
        subtype: 'setup_command_failed',
        attempts: 2,
        message: 'Child failure message',
        assistantReason: 'rate_limited',
        providerOwnership: 'managed',
      },
      resultTruncated: true,
    };

    const stripped = stripChildCallbackFreeText(detailed);
    expect(stripped).not.toHaveProperty('result');
    expect(stripped).not.toHaveProperty('errorMessage');
    expect(stripped).not.toHaveProperty('branch');
    expect(stripped).not.toHaveProperty('failure.message');
    expect(stripped).toMatchObject({
      cloudAgentSessionId: payload.cloudAgentSessionId,
      status: 'failed',
      resultTruncated: true,
      failure: {
        code: 'workspace_setup_failed',
        stage: 'pre_dispatch',
        subtype: 'setup_command_failed',
        attempts: 2,
        assistantReason: 'rate_limited',
        providerOwnership: 'managed',
      },
    });

    const prompt = formatChildSessionCallbackMetadataPrompt(detailed);
    expect(prompt).not.toContain('Child result detail');
    expect(prompt).not.toContain('Child failure detail');
    expect(prompt).not.toContain('Child failure message');
    expect(prompt).not.toContain('child/branch');
    expect(parseChildSessionCallbackPrompt(prompt)).toEqual(stripped);
  });

  it('omits a failure object that contains only a message', () => {
    const stripped = stripChildCallbackFreeText({
      ...payload,
      failure: { message: 'Only a message' },
    });
    expect(stripped).not.toHaveProperty('failure');
  });

  it('omits a failure object whose remaining fields are undefined', () => {
    const stripped = stripChildCallbackFreeText({
      ...payload,
      failure: { code: undefined, attempts: undefined, message: 'Only a message' },
    });
    expect(stripped).not.toHaveProperty('failure');

    const prompt = formatChildSessionCallbackMetadataPrompt({
      ...payload,
      failure: { code: undefined, message: 'Only a message' },
    });
    expect(prompt).not.toContain('"failure":{}');
    expect(parseChildSessionCallbackPrompt(prompt)).not.toHaveProperty('failure');
  });

  it('drops unlisted properties from callbacks and failures', () => {
    const detailed = {
      ...payload,
      status: 'failed',
      unexpectedCallbackText: 'Unlisted callback detail',
      failure: {
        code: 'assistant_error',
        stage: 'agent_activity',
        unexpectedFailureText: 'Unlisted failure detail',
      },
    } as unknown as ChildSessionCallbackPayload;

    const stripped = stripChildCallbackFreeText(detailed);
    expect(stripped).not.toHaveProperty('unexpectedCallbackText');
    expect(stripped).not.toHaveProperty('failure.unexpectedFailureText');
    expect(stripped.failure).toEqual({ code: 'assistant_error', stage: 'agent_activity' });

    const prompt = formatChildSessionCallbackMetadataPrompt(detailed);
    expect(prompt).not.toContain('Unlisted callback detail');
    expect(prompt).not.toContain('Unlisted failure detail');
  });

  it('emits only the child session id for question metadata prompts', () => {
    const prompt = formatChildQuestionCallbackMetadataPrompt({
      cloudAgentSessionId: payload.cloudAgentSessionId,
      question: {
        id: 'question-1',
        questions: [
          {
            question: 'Child question text',
            header: 'Child header',
            options: [{ label: 'Child option', description: 'Child description', mode: 'single' }],
          },
        ],
      },
    });

    expect(prompt).not.toContain('question-1');
    expect(prompt).not.toContain('Child question text');
    expect(prompt).not.toContain('Child header');
    expect(prompt).not.toContain('Child option');
    expect(prompt).not.toContain('Child description');
    expect(JSON.parse(prompt.split('\n')[1])).toEqual({
      cloudAgentSessionId: payload.cloudAgentSessionId,
    });
  });
});
