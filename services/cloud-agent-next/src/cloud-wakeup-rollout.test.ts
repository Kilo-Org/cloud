import { expect, it, vi } from 'vitest';
import { isCloudWakeupEnabledForOrg } from './cloud-wakeup-rollout.js';
import { logger } from './logger.js';

it('disables the entire malformed list and reports it once without the input', () => {
  const orgId = '00000000-0000-4000-8000-000000000011';
  const invalid = { CLOUD_WAKEUP_ORG_IDS: `${orgId},invalid-entry` };
  const log = vi.spyOn(logger, 'withFields');
  try {
    expect(isCloudWakeupEnabledForOrg(invalid, orgId)).toBe(false);
    expect(isCloudWakeupEnabledForOrg(invalid, orgId)).toBe(false);
    expect(log.mock.calls).toEqual([
      [{ logTag: 'sandbox_control', diagnosticEvent: 'cloud_wakeup_org_allowlist_invalid' }],
    ]);
  } finally {
    log.mockRestore();
  }
});
