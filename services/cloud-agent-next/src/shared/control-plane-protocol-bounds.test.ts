import { describe, expect, it } from 'vitest';
import {
  CONTROL_PLANE_MAX_BATCH_EVENTS,
  controlPlaneAnswerReplySchema,
  controlPlaneEventsNotificationSchema,
  controlPlanePromptPayloadSchema,
  controlPlaneWrapperFrameSchema,
} from './control-plane-protocol.js';

const events = (length: number) =>
  Array.from({ length }, () => ({ type: 'message.part.delta', properties: {} }));

describe('control plane payload bounds', () => {
  it('refuses a session.events frame with more events than one batch holds', () => {
    const frame = (length: number) =>
      controlPlaneWrapperFrameSchema.safeParse({
        type: 'session.events',
        sessionId: 'workspace_1',
        events: events(length),
      }).success;
    expect(frame(CONTROL_PLANE_MAX_BATCH_EVENTS)).toBe(true);
    expect(frame(CONTROL_PLANE_MAX_BATCH_EVENTS + 1)).toBe(false);
  });

  it('refuses an unbounded events notification', () => {
    const notification = (length: number) =>
      controlPlaneEventsNotificationSchema.safeParse({ events: events(length) }).success;
    expect(notification(CONTROL_PLANE_MAX_BATCH_EVENTS)).toBe(true);
    expect(notification(CONTROL_PLANE_MAX_BATCH_EVENTS * 10)).toBe(false);
  });

  it('bounds the prompt agent variant to the shared runtime agent variant length', () => {
    const payload = (variant: string) => ({
      messageId: 'msg_1',
      turn: { type: 'prompt', prompt: '' },
      agent: { mode: 'code', model: 'a/b', variant },
    });
    expect(controlPlanePromptPayloadSchema.safeParse(payload('x'.repeat(50))).success).toBe(true);
    expect(controlPlanePromptPayloadSchema.safeParse(payload('x'.repeat(51))).success).toBe(false);
  });

  it.each([
    ['questions', Array.from({ length: 51 }, () => ['yes'])],
    ['selections', [Array.from({ length: 65 }, () => 'yes')]],
    ['answer text', [['a'.repeat(10_001)]]],
  ])('refuses an answer past its bound on %s', (_bound, answers) => {
    const reply = { action: 'answer', questionId: 'que_1' };
    expect(controlPlaneAnswerReplySchema.safeParse({ ...reply, answers }).success).toBe(false);
    expect(
      controlPlaneAnswerReplySchema.safeParse({
        ...reply,
        answers: [['a'.repeat(10_000)], ['yes', 'no']],
      }).success
    ).toBe(true);
  });
});
