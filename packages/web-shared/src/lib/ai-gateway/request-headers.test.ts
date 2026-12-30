import { describe, it, expect } from '@jest/globals';
import { GATEWAY_HEADER_VALUE_MAX_LENGTH } from '@kilocode/auto-routing-contracts';
import {
  extractFraudAndProjectHeaders,
  extractHeaderAndLimitLength,
  extractParentSessionId,
} from './request-headers';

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

describe('extractFraudAndProjectHeaders', () => {
  const projectIdFor = (value: string) =>
    extractFraudAndProjectHeaders(
      new Request('https://example.test', {
        headers: { 'X-KiloCode-ProjectId': value },
      }) as unknown as Parameters<typeof extractFraudAndProjectHeaders>[0]
    ).projectId;

  it('drops normalized project ids that contain a NUL byte', () => {
    expect(
      projectIdFor(
        'https://github.com/x/%00Auto-routing%20benchmarks%20%2F%20user%2Fmy-pool%2F0f3c2b1a-4d5e-4f60-8a9b-0c1d2e3f4a5b'
      )
    ).toBeNull();
  });

  it('drops project ids under the reserved benchmark namespace', () => {
    expect(projectIdFor('Auto-routing benchmarks / user/my-pool/abc')).toBeNull();
  });

  it('keeps valid repository URLs and plain project names', () => {
    expect(projectIdFor('https://github.com/Kilo-Org/handbook.git')).toBe('handbook');
    expect(projectIdFor('my-project')).toBe('my-project');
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
