import { describe, expect, it } from 'vitest';

import {
  BYOK_MODEL_LABEL,
  FREE_MODEL_DATA_LABEL,
  FREE_MODEL_FREE_LABEL,
  hasUserByokAvailable,
  isFreeModelOption,
  mayTrainOnYourPrompts,
  modelDataDisclosureBadges,
} from './model-data-disclosure';

describe('model data disclosure', () => {
  it('exports the shared English badge labels', () => {
    expect(BYOK_MODEL_LABEL).toBe('BYOK');
    expect(FREE_MODEL_FREE_LABEL).toBe('Free');
    expect(FREE_MODEL_DATA_LABEL).toBe('Data collected');
  });

  it('treats only explicit true predicates as available facts', () => {
    expect(isFreeModelOption({ id: 'm', isFree: true })).toBe(true);
    expect(isFreeModelOption({ id: 'm', isFree: false })).toBe(false);
    expect(isFreeModelOption({ id: 'm' })).toBe(false);
    expect(mayTrainOnYourPrompts({ id: 'm', mayTrainOnYourPrompts: true })).toBe(true);
    expect(mayTrainOnYourPrompts({ id: 'm' })).toBe(false);
    expect(hasUserByokAvailable({ id: 'm', hasUserByokAvailable: true })).toBe(true);
    expect(hasUserByokAvailable({ id: 'm' })).toBe(false);
  });

  it('shows Free for a free model without user BYOK', () => {
    expect(modelDataDisclosureBadges({ id: 'm', isFree: true })).toEqual({
      byok: false,
      free: true,
      collectsData: false,
    });
  });

  it('replaces Free with BYOK when user BYOK is available', () => {
    expect(
      modelDataDisclosureBadges({ id: 'm', isFree: true, hasUserByokAvailable: true })
    ).toEqual({
      byok: true,
      free: false,
      collectsData: false,
    });
  });

  it('keeps prompt-data collection independent of BYOK and Free', () => {
    expect(
      modelDataDisclosureBadges({
        id: 'm',
        isFree: true,
        hasUserByokAvailable: true,
        mayTrainOnYourPrompts: true,
      })
    ).toEqual({
      byok: true,
      free: false,
      collectsData: true,
    });
  });

  it('returns all false for an undefined or non-boolean model', () => {
    expect(modelDataDisclosureBadges(undefined)).toEqual({
      byok: false,
      free: false,
      collectsData: false,
    });
    expect(
      modelDataDisclosureBadges({
        id: 'm',
        isFree: 'yes' as unknown as boolean,
        mayTrainOnYourPrompts: 1 as unknown as boolean,
        hasUserByokAvailable: 'true' as unknown as boolean,
      })
    ).toEqual({
      byok: false,
      free: false,
      collectsData: false,
    });
  });
});
