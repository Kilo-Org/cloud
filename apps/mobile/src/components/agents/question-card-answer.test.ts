import { describe, expect, it } from 'vitest';

import {
  answerLabels,
  isAnswered,
  isCustomSelected,
  MULTI_NONE,
  type MultiAnswer,
  pressSingleChoice,
  SINGLE_NONE,
  type SingleAnswer,
  toggleMultiChoice,
  typeMultiCustom,
  typeSingleCustom,
} from './question-card-answer';

const OPTIONS = [{ label: 'Continue' }, { label: 'Stop' }];

describe('single-choice answers', () => {
  it('a preset press drops the custom selection the typed text made', () => {
    let answer: SingleAnswer = SINGLE_NONE;
    answer = typeSingleCustom(answer, true);
    expect(answer).toEqual({ kind: 'custom' });
    expect(isCustomSelected(answer)).toBe(true);
    expect(answerLabels(answer, 'deploy staging', OPTIONS)).toEqual(['deploy staging']);
    expect(isAnswered(answer, 'deploy staging')).toBe(true);

    // Tapping a preset replaces the custom answer, so its text is no longer
    // part of the payload even though the field still holds it.
    answer = pressSingleChoice(answer, 0);
    expect(answer).toEqual({ kind: 'one', choice: 0 });
    expect(answerLabels(answer, 'deploy staging', OPTIONS)).toEqual(['Continue']);
    expect(isAnswered(answer, 'deploy staging')).toBe(true);
  });

  it('typing empty text clears the custom answer and needs text to be answered', () => {
    const answer = typeSingleCustom({ kind: 'custom' }, false);
    expect(answer).toBe(SINGLE_NONE);
    expect(isAnswered(answer, '')).toBe(false);
    expect(isAnswered({ kind: 'custom' }, '   ')).toBe(false);
    expect(isAnswered({ kind: 'custom' }, 'deploy')).toBe(true);
  });

  it('keeps the answer reference when custom selection already matches the text state', () => {
    expect(typeSingleCustom(SINGLE_NONE, false)).toBe(SINGLE_NONE);
    const preset: SingleAnswer = { kind: 'one', choice: 0 };
    expect(typeSingleCustom(preset, false)).toBe(preset);
    const custom: SingleAnswer = { kind: 'custom' };
    expect(typeSingleCustom(custom, true)).toBe(custom);
    expect(typeSingleCustom(SINGLE_NONE, true)).toEqual({ kind: 'custom' });
    expect(typeSingleCustom(preset, true)).toEqual({ kind: 'custom' });
  });

  it('rejects an answer that holds a set of presets by type', () => {
    // @ts-expect-error A single-choice answer holds one choice index, not a set.
    const presetSet: SingleAnswer = { kind: 'presets', chosen: new Set([1, 2]) };
    expect(presetSet).toBeDefined();

    // @ts-expect-error A single-choice answer cannot hold presets beside the custom field.
    const combined: SingleAnswer = { kind: 'presets-and-custom', chosen: new Set([1]) };
    expect(combined).toBeDefined();
  });
});

describe('multi-choice answers', () => {
  it('toggles presets and keeps the typed custom answer beside them', () => {
    let answer: MultiAnswer = MULTI_NONE;
    answer = toggleMultiChoice(answer, 0);
    expect(answer).toEqual({ kind: 'presets', chosen: new Set([0]) });
    expect(answerLabels(answer, 'anything', OPTIONS)).toEqual(['Continue']);

    answer = toggleMultiChoice(answer, 1);
    expect(answer).toEqual({ kind: 'presets', chosen: new Set([0, 1]) });

    answer = typeMultiCustom(answer, true);
    expect(answer).toEqual({ kind: 'presets-and-custom', chosen: new Set([0, 1]) });
    expect(answerLabels(answer, 'deploy staging', OPTIONS)).toEqual([
      'Continue',
      'Stop',
      'deploy staging',
    ]);
  });

  it('typing text adds the custom answer and clearing it keeps the presets', () => {
    let answer: MultiAnswer = toggleMultiChoice(MULTI_NONE, 1);
    answer = typeMultiCustom(answer, true);
    expect(answer).toEqual({ kind: 'presets-and-custom', chosen: new Set([1]) });

    answer = typeMultiCustom(answer, false);
    expect(answer).toEqual({ kind: 'presets', chosen: new Set([1]) });

    expect(isAnswered(MULTI_NONE, 'text')).toBe(false);
    expect(isAnswered({ kind: 'custom' }, 'text')).toBe(true);
  });

  it('drops to none when the last preset and the custom answer are both removed', () => {
    let answer: MultiAnswer = typeMultiCustom(MULTI_NONE, true);
    expect(answer).toEqual({ kind: 'custom' });

    answer = toggleMultiChoice(answer, 0);
    expect(answer).toEqual({ kind: 'presets-and-custom', chosen: new Set([0]) });

    answer = toggleMultiChoice(answer, 0);
    expect(answer).toEqual({ kind: 'custom' });

    expect(typeMultiCustom(answer, false)).toBe(MULTI_NONE);
  });

  it('keeps the answer reference when custom membership already matches the text state', () => {
    const presets: MultiAnswer = { kind: 'presets', chosen: new Set([0]) };
    expect(typeMultiCustom(presets, false)).toBe(presets);
    expect(typeMultiCustom(presets, true)).toEqual({
      kind: 'presets-and-custom',
      chosen: presets.chosen,
    });

    const combined: MultiAnswer = { kind: 'presets-and-custom', chosen: new Set([0, 1]) };
    expect(typeMultiCustom(combined, true)).toBe(combined);
    expect(typeMultiCustom(combined, false)).toEqual({
      kind: 'presets',
      chosen: combined.chosen,
    });

    const custom: MultiAnswer = { kind: 'custom' };
    expect(typeMultiCustom(custom, true)).toBe(custom);
    expect(typeMultiCustom(MULTI_NONE, false)).toBe(MULTI_NONE);
    expect(typeMultiCustom(MULTI_NONE, true)).toEqual({ kind: 'custom' });
  });
});
