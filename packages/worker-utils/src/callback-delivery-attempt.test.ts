import { describe, expect, it } from 'vitest';
import {
  CALLBACK_DELIVERY_ATTEMPT_HEADER,
  CALLBACK_DELIVERY_ATTEMPT_LIMIT_HEADER,
  readCallbackDeliveryAttempt,
} from './callback-delivery-attempt.js';

function headers(values: Record<string, string>): { get(name: string): string | null } {
  return { get: name => values[name] ?? null };
}

describe('readCallbackDeliveryAttempt', () => {
  it('reads a delivery that still has attempts left', () => {
    expect(
      readCallbackDeliveryAttempt(
        headers({
          [CALLBACK_DELIVERY_ATTEMPT_HEADER]: '2',
          [CALLBACK_DELIVERY_ATTEMPT_LIMIT_HEADER]: '5',
        })
      )
    ).toEqual({ attempt: 2, limit: 5, last: false });
  });

  it('marks the delivery at the limit as the last one', () => {
    expect(
      readCallbackDeliveryAttempt(
        headers({
          [CALLBACK_DELIVERY_ATTEMPT_HEADER]: '5',
          [CALLBACK_DELIVERY_ATTEMPT_LIMIT_HEADER]: '5',
        })
      )
    ).toEqual({ attempt: 5, limit: 5, last: true });
  });

  it.each([
    ['no headers', {}],
    [
      'a missing limit',
      {
        [CALLBACK_DELIVERY_ATTEMPT_HEADER]: '3',
      },
    ],
    [
      'a malformed attempt',
      {
        [CALLBACK_DELIVERY_ATTEMPT_HEADER]: 'three',
        [CALLBACK_DELIVERY_ATTEMPT_LIMIT_HEADER]: '5',
      },
    ],
    [
      'a zero attempt',
      {
        [CALLBACK_DELIVERY_ATTEMPT_HEADER]: '0',
        [CALLBACK_DELIVERY_ATTEMPT_LIMIT_HEADER]: '5',
      },
    ],
    [
      'an attempt past the limit',
      {
        [CALLBACK_DELIVERY_ATTEMPT_HEADER]: '6',
        [CALLBACK_DELIVERY_ATTEMPT_LIMIT_HEADER]: '5',
      },
    ],
  ])('answers null for %s', (_case, values) => {
    expect(readCallbackDeliveryAttempt(headers(values))).toBeNull();
  });
});
