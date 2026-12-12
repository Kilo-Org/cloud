import { describe, expect, it } from 'vitest';
import { MAX_SESSION_CLOSE_CONTINUATION_MESSAGE_IDS, SessionItemSchema } from './session-sync';
import { autoTurnClose, legacyClose, manualTurnClose } from '../test-fixtures/session-close';

describe('session_close wire', () => {
  it.each([autoTurnClose, manualTurnClose, legacyClose])(
    'preserves producer and legacy data',
    item => {
      expect(SessionItemSchema.parse(JSON.parse(JSON.stringify(item)))).toEqual(item);
    }
  );

  it('accepts superseded and a starting id without optional attribution', () => {
    const item = { type: 'session_close', data: { reason: 'superseded', turnId: 'msg_only' } };
    expect(SessionItemSchema.parse(item)).toEqual(item);
  });

  it.each([
    { turnId: 'not_a_message' },
    { turnId: 'msg/escape' },
    { turnId: `msg_${'x'.repeat(65)}` },
    { requestedModel: { providerID: 'kilo', modelID: 'model\u0000' } },
    { requestedModel: { providerID: 'kilo', modelID: 'x'.repeat(257) } },
    { requestedModel: 'kilo-auto/free' },
    { isAuto: 'true' },
    { continuationIds: ['not_a_message'] },
    {
      continuationIds: Array.from(
        { length: MAX_SESSION_CLOSE_CONTINUATION_MESSAGE_IDS + 1 },
        (_, i) => `msg_${i}`
      ),
    },
  ])('drops malformed attribution while retaining the close', invalid => {
    const result = SessionItemSchema.parse({
      type: 'session_close',
      data: { reason: 'interrupted', ...invalid },
    });
    expect(result).toMatchObject({ type: 'session_close', data: { reason: 'interrupted' } });
    if (result.type !== 'session_close') throw new Error('expected close');
    for (const key of Object.keys(invalid)) expect(Reflect.get(result.data, key)).toBeUndefined();
  });

  it('rejects an unknown reason', () => {
    expect(
      SessionItemSchema.safeParse({ type: 'session_close', data: { reason: 'done' } }).success
    ).toBe(false);
  });
});
