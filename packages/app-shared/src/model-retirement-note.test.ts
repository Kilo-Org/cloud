import { describe, expect, it } from 'vitest';
import { modelNameWithRetirement, retirementNoteSuffix } from './model-retirement-note';

describe('the English retirement suffix', () => {
  it('builds the note in en-US UTC', () => {
    expect(retirementNoteSuffix('2026-07-01')).toBe(' (retires Jul 1)');
  });

  it('builds no note without a valid date', () => {
    expect(retirementNoteSuffix(undefined)).toBe('');
    expect(retirementNoteSuffix('')).toBe('');
    expect(retirementNoteSuffix('not-a-date')).toBe('');
  });
});

describe('a model name with its retirement note', () => {
  it('appends the note to the name', () => {
    expect(modelNameWithRetirement({ name: 'Test Model', retires_on: '2026-07-01' })).toBe(
      'Test Model (retires Jul 1)'
    );
  });

  it('leaves the name alone without a date', () => {
    expect(modelNameWithRetirement({ name: 'Test Model' })).toBe('Test Model');
    expect(modelNameWithRetirement({ name: 'Test Model', retires_on: undefined })).toBe(
      'Test Model'
    );
  });
});
