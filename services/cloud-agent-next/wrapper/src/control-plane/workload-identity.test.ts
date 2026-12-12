import { describe, expect, it } from 'bun:test';
import { resolveWorkloadIdentity, separatesFromWrapper } from './workload-identity.js';

describe('workload identity', () => {
  it('rejects root and the wrapper identity', () => {
    expect(separatesFromWrapper({ uid: 0 })).toBe(false);
    expect(separatesFromWrapper({ uid: process.getuid?.() ?? 0 })).toBe(false);
    expect(resolveWorkloadIdentity({ KILO_WORKLOAD_UID: '0' })).toBeNull();
    expect(
      resolveWorkloadIdentity({ KILO_WORKLOAD_UID: String(process.getuid?.() ?? 0) })
    ).toBeNull();
  });
});
