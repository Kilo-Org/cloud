import { describe, expect, it } from 'vitest';

import { CODE_REVIEW_PLATFORMS } from '../code-review/enums';
import {
  AUDIT_BROWSER_POLICY_TAGS,
  AUDIT_PLATFORM_TAGS,
  ORGANIZATION_BROWSER_CONTROL_MODES,
  parseAuditDetail,
} from './index';

describe('audit detail tag vocabularies', () => {
  it('derives audit platform tags from the canonical code-review platform list', () => {
    expect(AUDIT_PLATFORM_TAGS).toBe(CODE_REVIEW_PLATFORMS);
    for (const platform of CODE_REVIEW_PLATFORMS) {
      expect(parseAuditDetail({ id: 'reviewAgent.platform', platform })).toEqual({
        id: 'reviewAgent.platform',
        platform,
      });
    }
  });

  it('derives audit browser-policy tags from the canonical browser-control modes', () => {
    expect(AUDIT_BROWSER_POLICY_TAGS).toBe(ORGANIZATION_BROWSER_CONTROL_MODES);
    for (const policy of ORGANIZATION_BROWSER_CONTROL_MODES) {
      expect(parseAuditDetail({ id: 'setting.browserControl', policy })).toEqual({
        id: 'setting.browserControl',
        policy,
      });
    }
  });
});
