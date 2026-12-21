import { describe, expect, it } from 'vitest';

import { mayReleaseStagedObject } from './staged-object-release';

describe('staged object release', () => {
  it('deletes the object this attempt wrote', () => {
    expect(
      mayReleaseStagedObject({
        ownsStagedObject: true,
        createdReservation: false,
        currentEtagMatches: false,
      })
    ).toBe(true);
  });

  it('deletes the reservation this attempt created while the key was empty', () => {
    expect(
      mayReleaseStagedObject({
        ownsStagedObject: false,
        createdReservation: true,
        currentEtagMatches: true,
      })
    ).toBe(true);
  });

  it('never deletes an occupied key it did not create', () => {
    expect(
      mayReleaseStagedObject({
        ownsStagedObject: false,
        createdReservation: false,
        currentEtagMatches: true,
      })
    ).toBe(false);
  });

  it('never deletes a reservation another attempt replaced', () => {
    expect(
      mayReleaseStagedObject({
        ownsStagedObject: false,
        createdReservation: true,
        currentEtagMatches: false,
      })
    ).toBe(false);
  });
});
