import { describe, expect, it, vi } from 'vitest';

import {
  applyVoiceDraftAtSelection,
  applyVoiceDraftToInput,
  prepareVoiceInsertion,
  resolvePreparedVoiceInsertion,
  resolveVoiceInsertion,
  type VoiceInputSelection,
} from './voice-input-draft';

type NativeCall = { text: string };
type ChangeCall = string;

function makeInput() {
  const calls: NativeCall[] = [];
  const input = {
    setNativeProps(props: { text: string }): void {
      calls.push({ text: props.text });
    },
  };
  return { input, calls };
}

function makeChange() {
  const calls: ChangeCall[] = [];
  const onChangeText = (draft: string): void => {
    calls.push(draft);
  };
  return { onChangeText, calls };
}

describe('applyVoiceDraftToInput', () => {
  it('calls input.setNativeProps before onChangeText with the same draft', () => {
    const { input, calls: nativeCalls } = makeInput();
    const { onChangeText, calls: changeCalls } = makeChange();
    const order: string[] = [];
    const wrappedInput = {
      setNativeProps(props: { text: string }): void {
        order.push('native');
        input.setNativeProps(props);
      },
    };
    const wrappedChange = (draft: string): void => {
      order.push('change');
      onChangeText(draft);
    };

    applyVoiceDraftToInput({
      draft: 'hello world',
      input: wrappedInput,
      onChangeText: wrappedChange,
    });

    expect(order).toEqual(['native', 'change']);
    expect(nativeCalls).toEqual([{ text: 'hello world' }]);
    expect(changeCalls).toEqual(['hello world']);
  });

  it('still invokes the change path when the input ref is null', () => {
    const { onChangeText, calls } = makeChange();

    applyVoiceDraftToInput({ draft: 'hello', input: null, onChangeText });

    expect(calls).toEqual(['hello']);
  });

  it('does not throw and does not call setNativeProps when the input ref is null', () => {
    const { onChangeText } = makeChange();

    expect(() => {
      applyVoiceDraftToInput({ draft: 'hello', input: null, onChangeText });
    }).not.toThrow();
  });

  it('truncates both the native prop and the change callback to the same capped value when maxLength is provided', () => {
    const { input, calls: nativeCalls } = makeInput();
    const { onChangeText, calls: changeCalls } = makeChange();

    applyVoiceDraftToInput({ draft: 'abcdefghij', input, maxLength: 4, onChangeText });

    expect(nativeCalls).toEqual([{ text: 'abcd' }]);
    expect(changeCalls).toEqual(['abcd']);
  });

  it('does not truncate when maxLength is omitted, even for a long draft', () => {
    const { input, calls: nativeCalls } = makeInput();
    const { onChangeText, calls: changeCalls } = makeChange();
    const longDraft = 'a'.repeat(200);

    applyVoiceDraftToInput({ draft: longDraft, input, onChangeText });

    expect(nativeCalls).toEqual([{ text: longDraft }]);
    expect(changeCalls).toEqual([longDraft]);
  });

  it('does not truncate when maxLength is larger than the draft', () => {
    const { input, calls: nativeCalls } = makeInput();
    const { onChangeText, calls: changeCalls } = makeChange();

    applyVoiceDraftToInput({ draft: 'hi', input, maxLength: 50, onChangeText });

    expect(nativeCalls).toEqual([{ text: 'hi' }]);
    expect(changeCalls).toEqual(['hi']);
  });

  it('normalizes a negative maxLength to an empty value for both native prop and callback', () => {
    const { input, calls: nativeCalls } = makeInput();
    const { onChangeText, calls: changeCalls } = makeChange();

    applyVoiceDraftToInput({ draft: 'hello', input, maxLength: -3, onChangeText });

    expect(nativeCalls).toEqual([{ text: '' }]);
    expect(changeCalls).toEqual(['']);
  });

  it('invokes the change callback exactly once per call', () => {
    const onChangeText = vi.fn<(draft: string) => void>();
    const input = {
      setNativeProps: vi.fn(),
    };

    applyVoiceDraftToInput({ draft: 'hello', input, onChangeText });

    expect(onChangeText).toHaveBeenCalledTimes(1);
  });
});

type SelectionNativeCall = { text: string; selection?: VoiceInputSelection };

function makeSelectionInput() {
  const calls: SelectionNativeCall[] = [];
  const input = {
    setNativeProps(props: { text: string; selection?: VoiceInputSelection }): void {
      calls.push({ text: props.text, selection: props.selection });
    },
  };
  return { input, calls };
}

describe('prepareVoiceInsertion', () => {
  it('computes the base-draft cuts, separators, and transcript room once', () => {
    const prepared = prepareVoiceInsertion({
      baseDraft: 'hello world',
      baseSelection: { start: 5, end: 5 },
      maxLength: 14,
    });

    expect(prepared).toEqual({
      prefix: 'hello',
      suffix: ' world',
      leading: ' ',
      trailing: '',
      room: 2,
    });
    expect(resolvePreparedVoiceInsertion(prepared, 'there')).toEqual({
      draft: 'hello th world',
      selection: { start: 8, end: 8 },
    });
    expect(resolvePreparedVoiceInsertion(prepared, 'goodbye')).toEqual({
      draft: 'hello go world',
      selection: { start: 8, end: 8 },
    });
  });

  it('never pads an empty transcript with orphan separators', () => {
    const prepared = prepareVoiceInsertion({
      baseDraft: 'hello world',
      baseSelection: { start: 5, end: 5 },
    });

    expect(resolvePreparedVoiceInsertion(prepared, '')).toEqual({
      draft: 'hello world',
      selection: { start: 5, end: 5 },
    });
  });

  it('treats space, newline, tab, and carriage return as existing separators', () => {
    for (const whitespace of [' ', '\n', '\t', '\r']) {
      const prepared = prepareVoiceInsertion({
        baseDraft: `a${whitespace}${whitespace}b`,
        baseSelection: { start: 2, end: 2 },
      });
      expect(resolvePreparedVoiceInsertion(prepared, 'x')).toEqual({
        draft: `a${whitespace}x${whitespace}b`,
        selection: { start: 3, end: 3 },
      });
    }
  });
});

describe('resolveVoiceInsertion', () => {
  it('inserts at the caret and lands the caret after the inserted text', () => {
    const result = resolveVoiceInsertion({
      baseDraft: 'hello world',
      baseSelection: { start: 5, end: 5 },
      transcript: 'there',
      maxLength: undefined,
    });

    expect(result.draft).toBe('hello there world');
    expect(result.selection).toEqual({ start: 11, end: 11 });
  });

  it('replaces the selected range', () => {
    const result = resolveVoiceInsertion({
      baseDraft: 'hello world',
      baseSelection: { start: 5, end: 11 },
      transcript: 'there',
      maxLength: undefined,
    });

    expect(result.draft).toBe('hello there');
    expect(result.selection).toEqual({ start: 11, end: 11 });
  });

  it('inserts at the draft end when no selection was reported', () => {
    const result = resolveVoiceInsertion({
      baseDraft: 'hello',
      baseSelection: null,
      transcript: 'world',
      maxLength: undefined,
    });

    expect(result.draft).toBe('hello world');
    expect(result.selection).toEqual({ start: 11, end: 11 });
  });

  it('truncates the transcript, not the surrounding text, at maxLength', () => {
    const result = resolveVoiceInsertion({
      baseDraft: 'hello world',
      baseSelection: { start: 5, end: 5 },
      transcript: 'there',
      maxLength: 14,
    });

    expect(result.draft).toBe('hello th world');
    expect(result.selection).toEqual({ start: 8, end: 8 });
  });

  it('treats space, newline, tab, and carriage return as existing separators around the caret', () => {
    for (const whitespace of [' ', '\n', '\t', '\r']) {
      const result = resolveVoiceInsertion({
        baseDraft: `a${whitespace}${whitespace}b`,
        baseSelection: { start: 2, end: 2 },
        transcript: 'x',
        maxLength: undefined,
      });

      expect(result.draft).toBe(`a${whitespace}x${whitespace}b`);
      expect(result.selection).toEqual({ start: 3, end: 3 });
    }
  });
});

describe('applyVoiceDraftAtSelection', () => {
  it('inserts finalized speech at the caret instead of replacing the draft', () => {
    const { input, calls } = makeSelectionInput();
    const changeCalls: string[] = [];
    const preparedInsertion = prepareVoiceInsertion({
      baseDraft: 'hello world',
      baseSelection: { start: 5, end: 5 },
    });

    const result = applyVoiceDraftAtSelection({
      preparedInsertion,
      currentDraft: 'hello world',
      expectedDraft: 'hello world',
      transcript: 'there',
      input,
      onChangeText: draft => {
        changeCalls.push(draft);
      },
    });

    expect(result).toEqual({
      kind: 'inserted',
      draft: 'hello there world',
      selection: { start: 11, end: 11 },
    });
    expect(calls).toEqual([{ text: 'hello there world', selection: { start: 11, end: 11 } }]);
    expect(changeCalls).toEqual(['hello there world']);
  });

  it('replaces the prior interim on the next result using the same prepared insertion', () => {
    const { input } = makeSelectionInput();
    const baseDraft = 'say hello';
    const preparedInsertion = prepareVoiceInsertion({
      baseDraft,
      baseSelection: { start: 4, end: 4 },
    });

    const first = applyVoiceDraftAtSelection({
      preparedInsertion,
      currentDraft: baseDraft,
      expectedDraft: baseDraft,
      transcript: 'good',
      input,
      onChangeText: () => undefined,
    });
    const second = applyVoiceDraftAtSelection({
      preparedInsertion,
      currentDraft: first.kind === 'inserted' ? first.draft : baseDraft,
      expectedDraft: first.kind === 'inserted' ? first.draft : baseDraft,
      transcript: 'good morning',
      input,
      onChangeText: () => undefined,
    });

    expect(second).toEqual({
      kind: 'inserted',
      draft: 'say good morning hello',
      selection: { start: 16, end: 16 },
    });
  });

  it('reuses the prepared insertion without re-slicing the base draft on later updates', () => {
    const { input } = makeSelectionInput();
    const baseDraft = 'draft word '.repeat(500);
    const preparedInsertion = prepareVoiceInsertion({
      baseDraft,
      baseSelection: { start: 3000, end: 3050 },
    });
    const originalSlice = Reflect.get(String.prototype, 'slice') as (
      this: string,
      start?: number,
      end?: number
    ) => string;
    const sliceSpy = vi.spyOn(String.prototype, 'slice');
    let draftSizedSlices = 0;
    sliceSpy.mockImplementation(function sliceDraft(this: string, start?: number, end?: number) {
      if (this.length >= baseDraft.length) {
        draftSizedSlices += 1;
      }
      return originalSlice.call(this, start, end);
    });
    try {
      let expectedDraft = baseDraft;
      for (let index = 0; index < 25; index += 1) {
        const result = applyVoiceDraftAtSelection({
          preparedInsertion,
          currentDraft: expectedDraft,
          expectedDraft,
          transcript: `spoken phrase ${index}`,
          input,
          onChangeText: () => undefined,
        });
        if (result.kind !== 'inserted') {
          throw new Error('expected insertion');
        }
        expectedDraft = result.draft;
      }
      expect(draftSizedSlices).toBe(0);
    } finally {
      sliceSpy.mockRestore();
    }
  });

  it('aborts and leaves the user text alone when the live draft diverged from the expected draft', () => {
    const { input, calls } = makeSelectionInput();
    const onChangeText = vi.fn<(draft: string) => void>();
    const preparedInsertion = prepareVoiceInsertion({
      baseDraft: 'hello world',
      baseSelection: { start: 5, end: 5 },
    });

    const result = applyVoiceDraftAtSelection({
      preparedInsertion,
      currentDraft: 'hello edited world',
      expectedDraft: 'hello world',
      transcript: 'there',
      input,
      onChangeText,
    });

    expect(result).toEqual({ kind: 'aborted' });
    expect(calls).toEqual([]);
    expect(onChangeText).not.toHaveBeenCalled();
  });

  it('still reports the inserted draft when the input ref is null', () => {
    const preparedInsertion = prepareVoiceInsertion({
      baseDraft: 'hello',
      baseSelection: null,
    });

    const result = applyVoiceDraftAtSelection({
      preparedInsertion,
      currentDraft: 'hello',
      expectedDraft: 'hello',
      transcript: 'world',
      input: null,
      onChangeText: () => undefined,
    });

    expect(result).toEqual({
      kind: 'inserted',
      draft: 'hello world',
      selection: { start: 11, end: 11 },
    });
  });
});
