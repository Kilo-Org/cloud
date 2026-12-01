import { describe, it, expect } from 'vitest';
import {
  isTransientDurableObjectFailure,
  isDurableObjectRetryDeadline,
  isMissingDurableObjectMethod,
  isNetworkConnectionLost,
} from './durable-object-failure.js';

describe('isTransientDurableObjectFailure', () => {
  it('accepts the platform retryable flag when it survives the RPC boundary', () => {
    const error = Object.assign(new Error('anything'), { retryable: true });
    expect(isTransientDurableObjectFailure(error)).toBe(true);
  });

  it('accepts every observed overload family', () => {
    for (const message of [
      'Durable Object is overloaded. Too many requests queued.',
      'Durable Object is overloaded. Too much data queued.',
      'Durable Object is overloaded. Requests queued for too long.',
      'Durable Object is overloaded. Too many requests for the same object within a 10 second window.',
      'Your account is generating too much load on Durable Objects. Please back off and try again later.',
    ]) {
      expect(isTransientDurableObjectFailure(new Error(message))).toBe(true);
    }
  });

  it('accepts isolate resets and dropped connections', () => {
    for (const message of [
      "Durable Object's isolate exceeded its memory limit and was reset.",
      'Durable Object reset because its code was updated.',
      'Network connection lost.',
    ]) {
      expect(isTransientDurableObjectFailure(new Error(message))).toBe(true);
    }
  });

  it('accepts an infrastructure overload marked only with the overloaded flag', () => {
    // Cloudflare sets `overloaded` on infrastructure overloads and does not set
    // `retryable`; the message wording is undocumented and may change.
    const error = Object.assign(new Error('Too much traffic for this object'), {
      overloaded: true,
    });
    expect(isTransientDurableObjectFailure(error)).toBe(true);
  });

  it('rejects an answer the platform flagged as non-transient', () => {
    expect(
      isTransientDurableObjectFailure(
        Object.assign(new Error('Ticket already consumed'), { retryable: false, overloaded: false })
      )
    ).toBe(false);
  });

  it('rejects an operation that answered with its own error', () => {
    expect(isTransientDurableObjectFailure(new Error('Ticket already consumed'))).toBe(false);
    expect(isTransientDurableObjectFailure(new Error('Session not found'))).toBe(false);
    expect(
      isTransientDurableObjectFailure(Object.assign(new Error('x'), { retryable: false }))
    ).toBe(false);
  });

  it('rejects values that are not errors', () => {
    expect(isTransientDurableObjectFailure(null)).toBe(false);
    expect(isTransientDurableObjectFailure(undefined)).toBe(false);
    expect(
      isTransientDurableObjectFailure('Durable Object is overloaded. Too much data queued.')
    ).toBe(false);
  });
});

describe('isNetworkConnectionLost', () => {
  it('matches the exact platform connection-lost text', () => {
    expect(isNetworkConnectionLost(new Error('Network connection lost.'))).toBe(true);
  });

  it('does not match near-miss or application messages', () => {
    for (const message of [
      'Network connection lost',
      'Network connection lost. Retry later.',
      'network connection lost.',
      'Session not found',
    ]) {
      expect(isNetworkConnectionLost(new Error(message))).toBe(false);
    }
  });

  it('does not match other transient platform failures', () => {
    expect(
      isNetworkConnectionLost(new Error('Durable Object reset because its code was updated.'))
    ).toBe(false);
    expect(isNetworkConnectionLost(Object.assign(new Error('busy'), { retryable: true }))).toBe(
      false
    );
  });

  it('rejects values that are not errors', () => {
    expect(isNetworkConnectionLost(null)).toBe(false);
    expect(isNetworkConnectionLost(undefined)).toBe(false);
    expect(isNetworkConnectionLost('Network connection lost.')).toBe(false);
  });
});

describe('isDurableObjectRetryDeadline', () => {
  it('recognizes the retry scope deadline', () => {
    expect(
      isDurableObjectRetryDeadline(
        new DOMException('Durable Object retry deadline exceeded', 'TimeoutError')
      )
    ).toBe(true);
  });

  it('does not treat an ordinary error as a deadline', () => {
    expect(isDurableObjectRetryDeadline(new Error('boom'))).toBe(false);
  });
});

describe('isMissingDurableObjectMethod', () => {
  it.each(['the method ', ''])('accepts the exact receiver error with prefix %j', prefix => {
    expect(
      isMissingDurableObjectMethod(
        new TypeError(`The RPC receiver does not implement ${prefix}"capabilities".`),
        'capabilities'
      )
    ).toBe(true);
  });

  it('does not mistake a transport error, another method, or a generic error for absence', () => {
    expect(isMissingDurableObjectMethod(new TypeError('Network connection lost.'), 'probe')).toBe(
      false
    );
    expect(
      isMissingDurableObjectMethod(
        new TypeError('The RPC receiver does not implement "write".'),
        'probe'
      )
    ).toBe(false);
    expect(
      isMissingDurableObjectMethod(
        new Error('The RPC receiver does not implement "probe".'),
        'probe'
      )
    ).toBe(false);
  });
});
