import { describe, it, expect } from '@jest/globals';
import { GATEWAY_HEADER_VALUE_MAX_LENGTH } from '@kilocode/auto-routing-contracts';
import { extractHeaderAndLimitLength, extractParentSessionId } from './request-headers';

describe('extractHeaderAndLimitLength', () => {
  // The auto-routing mirror contract relies on this helper never returning
  // an empty or whitespace-only string: MirrorPayloadSchema rejects the
  // whole payload on `.min(1)` identity fields, so '' must coerce to null.
  it('returns null for missing, empty, and whitespace-only headers', () => {
    const request = new Request('https://example.test', {
      headers: { 'x-empty': '', 'x-blank': '   ', 'x-padded': '  value  ' },
    }) as unknown as Parameters<typeof extractHeaderAndLimitLength>[0];

    expect(extractHeaderAndLimitLength(request, 'x-missing')).toBeNull();
    expect(extractHeaderAndLimitLength(request, 'x-empty')).toBeNull();
    expect(extractHeaderAndLimitLength(request, 'x-blank')).toBeNull();
    expect(extractHeaderAndLimitLength(request, 'x-padded')).toBe('value');
  });

  it('caps header values at the shared gateway limit before trimming', () => {
    expect(GATEWAY_HEADER_VALUE_MAX_LENGTH).toBe(500);
    const request = new Request('https://example.test', {
      headers: { 'x-long': 'a'.repeat(600) },
    }) as unknown as Parameters<typeof extractHeaderAndLimitLength>[0];

    expect(extractHeaderAndLimitLength(request, 'x-long')).toBe(
      'a'.repeat(GATEWAY_HEADER_VALUE_MAX_LENGTH)
    );
  });
});

describe('extractParentSessionId', () => {
  it('accepts a parent session id at the shared limit and rejects longer ones', () => {
    const atLimit = 'a'.repeat(GATEWAY_HEADER_VALUE_MAX_LENGTH);
    const requestAtLimit = new Request('https://example.test', {
      headers: { 'x-kilocode-parent-taskid': atLimit },
    }) as unknown as Parameters<typeof extractParentSessionId>[0];
    const requestOverLimit = new Request('https://example.test', {
      headers: { 'x-kilocode-parent-taskid': `${atLimit}a` },
    }) as unknown as Parameters<typeof extractParentSessionId>[0];

    expect(extractParentSessionId(requestAtLimit)).toBe(atLimit);
    expect(extractParentSessionId(requestOverLimit)).toBeNull();
  });
});
