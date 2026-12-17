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

  function parsedRequestedModel(modelID: string) {
    const result = SessionItemSchema.parse({
      type: 'session_close',
      data: { ...manualTurnClose.data, requestedModel: { providerID: 'kilo', modelID } },
    });
    if (result.type !== 'session_close') throw new Error('expected close');
    expect(result.data.turnId).toBe(manualTurnClose.data.turnId);
    return result.data.requestedModel;
  }

  const hex = (codes: number[]) =>
    codes.map((code): [string, number] => [code.toString(16).padStart(4, '0'), code]);

  it.each(hex([0x00, 0x1f, 0x7f, 0x80, 0x9f]))(
    'drops a requested model with control character U+%s and keeps the turn',
    (_label, code) => {
      expect(parsedRequestedModel(`model${String.fromCodePoint(code)}`)).toBeUndefined();
    }
  );

  it.each(hex([0x20, 0x7e, 0xa0]))(
    'keeps a requested model with character U+%s',
    (_label, code) => {
      const modelID = `model${String.fromCodePoint(code)}`;
      expect(parsedRequestedModel(modelID)).toEqual({ providerID: 'kilo', modelID });
    }
  );

  it('keeps a requested model with multibyte characters', () => {
    const modelID = 'modèle-模型-🚀';
    expect(parsedRequestedModel(modelID)).toEqual({ providerID: 'kilo', modelID });
  });

  it.each(hex([0xd800, 0xdbff, 0xdc00, 0xdfff]))(
    'drops a requested model with lone surrogate U+%s and keeps the turn',
    (_label, code) => {
      const modelID = JSON.parse(`"model\\u${code.toString(16)}"`) as string;
      expect(parsedRequestedModel(modelID)).toBeUndefined();
    }
  );

  it.each(hex([0xd7ff, 0xe000]))(
    'keeps a requested model with character U+%s next to the surrogate range',
    (_label, code) => {
      const modelID = `model${String.fromCodePoint(code)}`;
      expect(parsedRequestedModel(modelID)).toEqual({ providerID: 'kilo', modelID });
    }
  );

  it('keeps a requested model with a valid astral character', () => {
    const modelID = JSON.parse('"model\\ud83d\\ude80"') as string;
    expect(modelID).toBe('model🚀');
    expect(parsedRequestedModel(modelID)).toEqual({ providerID: 'kilo', modelID });
  });

  it.each([
    { providerID: '\ud800kilo', modelID: 'm' },
    { providerID: 'kilo', modelID: 'm', variant: 'high\udfff' },
  ])('drops a requested model with a lone surrogate in any field', requestedModel => {
    const result = SessionItemSchema.parse({
      type: 'session_close',
      data: { ...manualTurnClose.data, requestedModel },
    });
    if (result.type !== 'session_close') throw new Error('expected close');
    expect(result.data.turnId).toBe(manualTurnClose.data.turnId);
    expect(result.data.requestedModel).toBeUndefined();
  });

  it('rejects an unknown reason', () => {
    expect(
      SessionItemSchema.safeParse({ type: 'session_close', data: { reason: 'done' } }).success
    ).toBe(false);
  });
});
