import { describe, it, expect } from 'vitest';
import {
  classifyDurableObjectFailure,
  classifyDurableObjectPlatformFailure,
  classifyDurableObjectPlatformMessage,
  isDurableObjectOverloaded,
  isTransientDurableObjectFailure,
  isTransientR2Failure,
  isDurableObjectRetryDeadline,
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
      "The Durable Object's code has been updated, this version can no longer access storage.",
      'Internal error in Durable Object storage write caused object to be reset.',
      'Network connection lost.',
      'broken',
      'Durable Object is broken.',
    ]) {
      expect(isTransientDurableObjectFailure(new Error(message))).toBe(true);
    }
  });

  it('accepts a Durable Object storage startup reset with its reference suffix', () => {
    // The platform does not mark this storage startup failure retryable, and it
    // appends an instance reference, so only the class text identifies it.
    for (const message of [
      'Internal error while starting up Durable Object storage caused object to be reset',
      'Internal error while starting up Durable Object storage caused object to be reset.',
      'Internal error while starting up Durable Object storage caused object to be reset; reference = abc123',
    ]) {
      expect(isTransientDurableObjectFailure(new Error(message))).toBe(true);
    }
  });

  it('accepts Cloudflare internal reference errors and storage timeout resets', () => {
    for (const message of [
      'internal error; reference = abc123',
      'Internal error in Durable Object storage caused object to be reset',
      'Internal error in Durable Object storage read caused object to be reset; reference = abc123',
      'Internal error in Durable Object storage write caused object to be reset; reference = abc123',
      'Internal error in Durable Object storage deleteAll() caused object to be reset; reference = abc123',
      'Durable Object storage operation exceeded timeout which caused object to be reset.',
      'Durable Object exceeded its CPU time limit and was reset.',
      'A call to blockConcurrencyWhile() in a Durable Object waited for too long. The call was canceled and the Durable Object was reset.',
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

describe('isDurableObjectOverloaded', () => {
  it('accepts the overload flag and documented overload texts', () => {
    expect(isDurableObjectOverloaded(Object.assign(new Error('busy'), { overloaded: true }))).toBe(
      true
    );
    expect(
      isDurableObjectOverloaded(new Error('Durable Object is overloaded. Too much data queued.'))
    ).toBe(true);
    expect(
      isDurableObjectOverloaded(
        new Error(
          'Your account is generating too much load on Durable Objects. Please back off and try again later.'
        )
      )
    ).toBe(true);
  });

  it('rejects transient resets and application errors', () => {
    expect(
      isDurableObjectOverloaded(new Error('Durable Object reset because its code was updated.'))
    ).toBe(false);
    expect(isDurableObjectOverloaded(new Error('Network connection lost.'))).toBe(false);
    expect(isDurableObjectOverloaded(new Error('Session not found'))).toBe(false);
    expect(isDurableObjectOverloaded(null)).toBe(false);
    expect(isDurableObjectOverloaded('Durable Object is overloaded. Too much data queued.')).toBe(
      false
    );
  });
});

describe('isTransientR2Failure', () => {
  it('accepts R2 codes and flags that a retry can clear', () => {
    for (const error of [
      new Error('put: We encountered an internal error. Please try again. (10001)'),
      Object.assign(new Error('storage rejected'), { code: 10001 }),
      Object.assign(new Error('storage rejected'), { code: '10001' }),
      Object.assign(new Error('anything'), { retryable: true }),
      Object.assign(new Error('wrapped'), {
        cause: new Error('put: We encountered an internal error. Please try again. (10001)'),
      }),
    ]) {
      expect(isTransientR2Failure(error)).toBe(true);
    }
  });

  it('rejects validation, permission, and unclassified failures', () => {
    for (const error of [
      new Error('put: The object already exists. (10000)'),
      new Error('put: Access Denied (10003)'),
      new Error('r2 failed'),
      Object.assign(new Error('rejected'), { retryable: false, code: 10003 }),
    ]) {
      expect(isTransientR2Failure(error)).toBe(false);
    }
    expect(isTransientR2Failure(null)).toBe(false);
    expect(isTransientR2Failure('(10001)')).toBe(false);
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

describe('classifyDurableObjectFailure', () => {
  it('classifies every documented overload family into a bounded kind', () => {
    for (const [message, kind] of [
      ['Durable Object is overloaded. Too many requests queued.', 'overloaded_queued_requests'],
      ['Durable Object is overloaded. Too much data queued.', 'overloaded_queued_bytes'],
      ['Durable Object is overloaded. Requests queued for too long.', 'overloaded_queue_timeout'],
      [
        'Durable Object is overloaded. Too many requests for the same object within a 10 second window.',
        'overloaded_object_rate',
      ],
      [
        'Your account is generating too much load on Durable Objects. Please back off and try again later.',
        'overloaded_account_rate',
      ],
    ] as const) {
      expect(classifyDurableObjectFailure(new Error(message))).toBe(kind);
    }
    expect(
      classifyDurableObjectFailure(
        Object.assign(new Error('Durable Object is overloaded. Too much data queued.'), {
          overloaded: true,
        })
      )
    ).toBe('overloaded_queued_bytes');
    expect(
      classifyDurableObjectFailure(Object.assign(new Error('busy'), { overloaded: true }))
    ).toBe('overloaded');
  });

  it('preserves the event-service reason precedence', () => {
    expect(
      classifyDurableObjectFailure(
        new DOMException('Durable Object retry deadline exceeded', 'TimeoutError')
      )
    ).toBe('deadline_exceeded');
    expect(
      classifyDurableObjectFailure(
        Object.assign(new Error('internal error; reference = abc123'), { overloaded: true })
      )
    ).toBe('internal_error');
    expect(
      classifyDurableObjectFailure(
        Object.assign(new Error('Network connection lost.'), { overloaded: true })
      )
    ).toBe('overloaded');
    expect(classifyDurableObjectFailure(new Error('Network connection lost.'))).toBe(
      'connection_lost'
    );
  });

  it('keeps documented overload message families ahead of the call-scope deadline', () => {
    expect(
      classifyDurableObjectFailure(
        new DOMException('Durable Object is overloaded. Too much data queued.', 'TimeoutError')
      )
    ).toBe('overloaded_queued_bytes');
    expect(
      classifyDurableObjectFailure(
        new DOMException(
          'Your account is generating too much load on Durable Objects. Please back off and try again later.',
          'TimeoutError'
        )
      )
    ).toBe('overloaded_account_rate');
    expect(
      classifyDurableObjectFailure(
        new DOMException('internal error; reference = abc123', 'TimeoutError')
      )
    ).toBe('internal_error');
  });

  it('classifies resets including the updated-code text, and falls back to retryable', () => {
    for (const message of [
      'Durable Object reset because its code was updated.',
      "The Durable Object's code has been updated, this version can no longer access storage.",
      'Internal error in Durable Object storage write caused object to be reset.',
      'A call to blockConcurrencyWhile() in a Durable Object waited for too long. The call was canceled and the Durable Object was reset.',
    ]) {
      expect(classifyDurableObjectFailure(new Error(message))).toBe('reset');
    }
    expect(classifyDurableObjectFailure(new Error('Durable Object is broken.'))).toBe('broken');
    expect(
      classifyDurableObjectFailure(Object.assign(new Error('anything'), { retryable: true }))
    ).toBe('retryable');
  });

  it('returns undefined for unrecognized and non-object values', () => {
    expect(classifyDurableObjectFailure(new Error('Ticket already consumed'))).toBeUndefined();
    expect(classifyDurableObjectFailure(new Error('internal error'))).toBeUndefined();
    expect(classifyDurableObjectFailure(null)).toBeUndefined();
    expect(classifyDurableObjectFailure('Durable Object is overloaded.')).toBeUndefined();
  });
});

describe('isDurableObjectRetryDeadline', () => {
  it('recognizes the call scope deadline', () => {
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

describe('classifyDurableObjectPlatformFailure', () => {
  it('classifies canonical platform message families', () => {
    const cases: [string, string][] = [
      ['Durable Object is overloaded. Too much data queued.', 'overloaded_queued_bytes'],
      [
        'Your account is generating too much load on Durable Objects. Please back off and try again later.',
        'overloaded_account_rate',
      ],
      ['Durable Object reset because its code was updated.', 'code_updated_reset'],
      ["The Durable Object's code has been updated", 'code_updated_reset'],
      [
        'Internal error while starting up Durable Object storage caused object to be reset',
        'storage_startup_reset',
      ],
      [
        'Internal error in Durable Object storage caused object to be reset',
        'storage_internal_reset',
      ],
      [
        'Internal error in Durable Object storage read caused object to be reset',
        'storage_read_reset',
      ],
      [
        'Internal error in Durable Object storage write caused object to be reset',
        'storage_write_reset',
      ],
      [
        'Internal error in Durable Object storage deleteAll() caused object to be reset',
        'storage_delete_all_reset',
      ],
      [
        'Durable Object storage operation exceeded timeout which caused object to be reset.',
        'storage_timeout_reset',
      ],
      [
        'Durable Object storage operation exceeded timeout which caused object to be reset',
        'storage_timeout_reset',
      ],
      ['Durable Object exceeded its CPU time limit and was reset.', 'cpu_limit_reset'],
      ["Durable Object's isolate exceeded its memory limit and was reset.", 'memory_limit_reset'],
      [
        "Durable Object's isolate exceeded its memory limit due to overflowing the storage cache. " +
          'This could be due to writing too many values to storage without stopping to wait for writes to complete, ' +
          'or due to reading too many values in a single operation (e.g. a large list()). ' +
          'All objects in the isolate were reset.',
        'memory_limit_reset',
      ],
      [
        'A call to blockConcurrencyWhile() in a Durable Object waited for too long. ' +
          'The call was canceled and the Durable Object was reset.',
        'concurrency_timeout_reset',
      ],
      ['Network connection lost.', 'connection_lost'],
      ['internal error; reference = abc123', 'internal_error'],
      ['internal error', 'internal_error'],
      [
        'The RPC receiver does not implement the method listWorkspaceArtifacts',
        'rpc_method_missing',
      ],
      ['Durable Object is broken.', 'broken'],
    ];
    for (const [message, kind] of cases) {
      expect(classifyDurableObjectPlatformFailure(new Error(message))?.kind).toBe(kind);
    }
    expect(classifyDurableObjectPlatformFailure(null)).toBeUndefined();
    expect(
      classifyDurableObjectPlatformFailure(new Error('Ticket already consumed'))
    ).toBeUndefined();
    expect(classifyDurableObjectPlatformFailure('Durable Object is broken.')).toBeUndefined();
  });

  it('reports bounded reference-token states for resets and internal errors', () => {
    expect(
      classifyDurableObjectPlatformMessage(
        'Internal error in Durable Object storage caused object to be reset'
      )?.reference
    ).toBe('none');
    expect(
      classifyDurableObjectPlatformMessage(
        'Internal error in Durable Object storage caused object to be reset; reference = abc123'
      )?.reference
    ).toBe('valid');
    expect(
      classifyDurableObjectPlatformMessage(
        'Internal error in Durable Object storage caused object to be reset; reference = two tokens'
      )?.reference
    ).toBe('invalid');
    expect(classifyDurableObjectPlatformMessage('internal error')?.reference).toBe('none');
    expect(
      classifyDurableObjectPlatformMessage('internal error; reference = abc123')?.reference
    ).toBe('valid');
    expect(classifyDurableObjectPlatformMessage('internal error; reference = ')?.reference).toBe(
      'invalid'
    );
    expect(
      classifyDurableObjectPlatformMessage(
        'Internal error in Durable Object storage write caused object to be reset; reference = abc123'
      )?.reference
    ).toBe('valid');
    expect(
      classifyDurableObjectPlatformMessage(
        'Internal error in Durable Object storage write caused object to be reset'
      )?.reference
    ).toBe('none');
  });

  it('keeps the storage-cache memory reset transient and overload classification aligned', () => {
    const memoryReset = new Error(
      "Durable Object's isolate exceeded its memory limit due to overflowing the storage cache. " +
        'This could be due to writing too many values to storage without stopping to wait for writes to complete, ' +
        'or due to reading too many values in a single operation (e.g. a large list()). ' +
        'All objects in the isolate were reset.'
    );
    expect(isTransientDurableObjectFailure(memoryReset)).toBe(true);
    expect(
      isDurableObjectOverloaded(new Error('Durable Object is overloaded. Too much data queued.'))
    ).toBe(true);
    expect(
      isDurableObjectOverloaded(new Error('The RPC receiver does not implement the method x'))
    ).toBe(false);
  });

  it('accepts the period-less storage timeout reset as transient', () => {
    const reset = new Error(
      'Durable Object storage operation exceeded timeout which caused object to be reset'
    );
    expect(classifyDurableObjectPlatformFailure(reset)?.kind).toBe('storage_timeout_reset');
    expect(isTransientDurableObjectFailure(reset)).toBe(true);
    expect(classifyDurableObjectFailure(reset)).toBe('reset');
  });
});
