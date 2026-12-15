jest.mock('@sentry/nextjs', () => ({ captureMessage: jest.fn() }));

import { beforeEach, describe, expect, it } from '@jest/globals';
import { captureMessage } from '@sentry/nextjs';
import type { OrganizationSettings } from '@kilocode/db/schema-types';
import {
  createEmptyEnkryptOutputDetectors,
  createDefaultEnkryptInputDetectors,
  type EnkryptDetectRequestDetectors,
} from './detectors';
import {
  enkryptInputGuardrailAppliesTo,
  enkryptInputGuardrailGroupId,
  resolveEnkryptInputGuardrail,
  splitEnkryptInputGuardrail,
  type EnkryptGuardrailConfig,
} from './settings';

const organizationId = '00000000-0000-4000-8000-000000000002';
const groupId = '00000000-0000-4000-8000-000000000003';
const otherGroupId = '00000000-0000-4000-8000-000000000004';
const mockCaptureMessage = jest.mocked(captureMessage);

function resolve(settings: OrganizationSettings | undefined) {
  return resolveEnkryptInputGuardrail(
    organizationId,
    settings && { kilo_encrypt: true, ...settings }
  );
}

describe('resolveEnkryptInputGuardrail', () => {
  it.each([
    ['not granted', { enkrypt: { input_guardrail: { enabled: true } } }],
    ['revoked', { kilo_encrypt: false, enkrypt: { input_guardrail: { enabled: true } } }],
  ] satisfies [string, OrganizationSettings][])(
    'is off when kilo_encrypt is %s, even with the guardrail enabled',
    (_name, settings) => {
      expect(resolveEnkryptInputGuardrail(organizationId, settings)).toBeNull();
    }
  );

  it.each([
    ['no settings', undefined],
    ['no guardrail setting', { data_collection: 'deny' }],
    ['an Enkrypt setting without a guardrail', { enkrypt: {} }],
    ['a disabled guardrail', { enkrypt: { input_guardrail: { enabled: false } } }],
    [
      'an invalid guardrail',
      { enkrypt: { input_guardrail: { enabled: 'yes' } } } as unknown as OrganizationSettings,
    ],
  ] satisfies [string, OrganizationSettings | undefined][])('is off for %s', (_name, settings) => {
    expect(resolve(settings)).toBeNull();
  });

  it('applies the defaults, logging prompt injection, and scans tool results when no detectors were saved', () => {
    expect(resolve({ enkrypt: { input_guardrail: { enabled: true } } })).toEqual({
      status: 'ready',
      detectors: {
        injection_attack: { enabled: true, need_explanation: false },
      },
      blockingDetectors: [],
    });
  });

  it('uses the saved configurable detectors and scans tool results even if a save turned them off', () => {
    const detectors = createDefaultEnkryptInputDetectors();
    detectors.injection_attack.action = 'block';
    detectors.pii = { enabled: true, action: 'block', groups: ['personal_info', 'credentials'] };

    expect(
      resolve({
        enkrypt: { input_guardrail: { enabled: true, ...{ scan_tool_results: false }, detectors } },
      })
    ).toEqual({
      status: 'ready',
      detectors: {
        injection_attack: { enabled: true, need_explanation: false },
        pii: {
          enabled: true,
          entities: [],
          groups: ['personal_info', 'credentials'],
          exclude: ['password'],
        },
      },
      blockingDetectors: ['injection_attack', 'pii'],
    });
  });

  it('blocks on PII detection with the recommended groups and exclusions', () => {
    const detectors = createDefaultEnkryptInputDetectors();
    detectors.pii = { enabled: true, action: 'block', groups: ['api_key', 'credentials'] };

    const config = resolve({ enkrypt: { input_guardrail: { enabled: true, detectors } } });
    expect(config).toEqual({
      status: 'ready',
      detectors: {
        injection_attack: { enabled: true, need_explanation: false },
        pii: {
          enabled: true,
          entities: [],
          groups: ['api_key', 'credentials'],
          exclude: ['password'],
        },
      },
      blockingDetectors: ['pii'],
    });
    if (config?.status !== 'ready') throw new Error('Expected a ready guardrail');
    expect(splitEnkryptInputGuardrail(config)).toEqual({
      blocking: {
        status: 'ready',
        detectors: {
          pii: {
            enabled: true,
            entities: [],
            groups: ['api_key', 'credentials'],
            exclude: ['password'],
          },
        },
        blockingDetectors: ['pii'],
      },
      logOnly: {
        status: 'ready',
        detectors: { injection_attack: { enabled: true, need_explanation: false } },
        blockingDetectors: [],
      },
    });
  });

  it('uses the recommended groups when none were configured and keeps the blocking action', () => {
    const detectors = {
      ...createDefaultEnkryptInputDetectors(),
      pii: { enabled: true, action: 'block', entities: ['secrets'] },
    };
    expect(resolve({ enkrypt: { input_guardrail: { enabled: true, detectors } } })).toEqual({
      status: 'ready',
      detectors: {
        injection_attack: { enabled: true, need_explanation: false },
        pii: {
          enabled: true,
          entities: [],
          groups: ['api_key', 'credentials'],
          exclude: ['password'],
        },
      },
      blockingDetectors: ['pii'],
    });
  });

  it('keeps blocking prompt injection saved before it had an action', () => {
    const { injection_attack, ...others } = createDefaultEnkryptInputDetectors();
    const detectors = { ...others, injection_attack: { enabled: injection_attack.enabled } };

    expect(resolve({ enkrypt: { input_guardrail: { enabled: true, detectors } } })).toMatchObject({
      status: 'ready',
      blockingDetectors: ['injection_attack'],
    });
  });

  it('scans log only PII detection in the log only call, never the blocking one', () => {
    const detectors = createDefaultEnkryptInputDetectors();
    detectors.injection_attack.action = 'block';
    detectors.pii = { enabled: true, action: 'log', groups: ['contact_info'] };
    const config = resolve({ enkrypt: { input_guardrail: { enabled: true, detectors } } });
    if (config?.status !== 'ready') throw new Error('Expected a ready guardrail');

    expect(config.blockingDetectors).toEqual(['injection_attack']);
    const { blocking, logOnly } = splitEnkryptInputGuardrail(config);
    expect(blocking).toEqual({
      ...config,
      detectors: { injection_attack: { enabled: true, need_explanation: false } },
    });
    expect(logOnly).toEqual({
      ...config,
      blockingDetectors: [],
      detectors: {
        pii: {
          enabled: true,
          entities: [],
          groups: ['contact_info'],
        },
      },
    });
  });

  it('ignores saved detectors that are not configurable, including policy violation', () => {
    const detectors = createDefaultEnkryptInputDetectors();
    detectors.injection_attack.action = 'block';
    detectors.policy_violation = {
      enabled: true,
      action: 'block',
      format: 'policy_text',
      policy_text: 'Never share customer records.',
      rules: [],
    };
    detectors.nsfw.enabled = true;
    detectors.keyword_detector = { enabled: true, action: 'block', banned_keywords: ['Phoenix'] };
    detectors.toxicity.enabled = true;

    expect(resolve({ enkrypt: { input_guardrail: { enabled: true, detectors } } })).toEqual({
      status: 'ready',
      detectors: { injection_attack: { enabled: true, need_explanation: false } },
      blockingDetectors: ['injection_attack'],
    });
  });

  it('is off when only detectors that are not configurable were saved as enabled', () => {
    const detectors = createDefaultEnkryptInputDetectors();
    detectors.injection_attack.enabled = false;
    detectors.policy_violation = {
      enabled: true,
      action: 'block',
      format: 'policy_text',
      policy_text: 'Never share customer records.',
      rules: [],
    };
    detectors.nsfw.enabled = true;

    expect(resolve({ enkrypt: { input_guardrail: { enabled: true, detectors } } })).toBeNull();
  });

  it('reports invalid saved detectors instead of weakening the policy', () => {
    expect(
      resolve({
        enkrypt: { input_guardrail: { enabled: true, detectors: { injection_attack: true } } },
      })
    ).toEqual({ status: 'invalid' });
  });

  it('logs prompt injection without blocking when the defaults were saved', () => {
    const detectors = createDefaultEnkryptInputDetectors();

    expect(resolve({ enkrypt: { input_guardrail: { enabled: true, detectors } } })).toEqual({
      status: 'ready',
      detectors: { injection_attack: { enabled: true, need_explanation: false } },
      blockingDetectors: [],
    });
  });

  it('resolves the same guardrail whether or not it is limited to a group', () => {
    expect(resolve({ enkrypt: { input_guardrail: { enabled: true, group_id: groupId } } })).toEqual(
      resolve({ enkrypt: { input_guardrail: { enabled: true } } })
    );
  });
});

describe('enkryptInputGuardrailGroupId', () => {
  it.each([
    ['no settings', undefined],
    ['no guardrail setting', {}],
    ['a guardrail without a group', { enkrypt: { input_guardrail: { enabled: true } } }],
    [
      'a guardrail with a null group',
      { enkrypt: { input_guardrail: { enabled: true, group_id: null } } },
    ],
    [
      'a guardrail with an empty group',
      { enkrypt: { input_guardrail: { enabled: true, group_id: '' } } },
    ],
    [
      'a guardrail with a group that is not a UUID',
      { enkrypt: { input_guardrail: { enabled: true, group_id: 'engineering' } } },
    ],
    [
      'an invalid guardrail',
      {
        enkrypt: { input_guardrail: { enabled: 'yes', group_id: groupId } },
      } as unknown as OrganizationSettings,
    ],
  ] satisfies [string, OrganizationSettings | undefined][])('is null for %s', (_name, settings) => {
    expect(enkryptInputGuardrailGroupId(settings)).toBeNull();
  });

  it.each([true, false])('returns the saved group when the guardrail enabled is %s', enabled => {
    expect(
      enkryptInputGuardrailGroupId({ enkrypt: { input_guardrail: { enabled, group_id: groupId } } })
    ).toBe(groupId);
  });
});

describe('enkryptInputGuardrailAppliesTo', () => {
  const limited: OrganizationSettings = {
    kilo_encrypt: true,
    enkrypt: { input_guardrail: { enabled: true, group_id: groupId } },
  };

  it('applies to every member when the guardrail is not limited to a group', () => {
    const settings: OrganizationSettings = {
      kilo_encrypt: true,
      enkrypt: { input_guardrail: { enabled: true } },
    };

    expect(enkryptInputGuardrailAppliesTo(settings, [])).toBe(true);
    expect(enkryptInputGuardrailAppliesTo(settings, [otherGroupId])).toBe(true);
    expect(enkryptInputGuardrailAppliesTo(undefined, [])).toBe(true);
  });

  it('applies to members of the group', () => {
    expect(enkryptInputGuardrailAppliesTo(limited, [otherGroupId, groupId])).toBe(true);
  });

  it('does not apply to members outside the group', () => {
    expect(enkryptInputGuardrailAppliesTo(limited, [])).toBe(false);
    expect(enkryptInputGuardrailAppliesTo(limited, [otherGroupId])).toBe(false);
  });
});

describe('splitEnkryptInputGuardrail', () => {
  const detectors = {
    injection_attack: { enabled: true, need_explanation: false },
    pii: { enabled: true, entities: [], groups: ['api_key'] },
    bias: { enabled: true },
  } satisfies EnkryptDetectRequestDetectors;

  it('scans blocking and log-only detectors separately', () => {
    expect(
      splitEnkryptInputGuardrail({
        status: 'ready',
        detectors,
        blockingDetectors: ['injection_attack'],
      })
    ).toEqual({
      blocking: {
        status: 'ready',
        detectors: { injection_attack: detectors.injection_attack },
        blockingDetectors: ['injection_attack'],
      },
      logOnly: {
        status: 'ready',
        detectors: { pii: detectors.pii, bias: detectors.bias },
        blockingDetectors: [],
      },
    });
  });

  it('makes only a blocking scan when every detector blocks', () => {
    const config: EnkryptGuardrailConfig = {
      status: 'ready',
      detectors,
      blockingDetectors: ['injection_attack', 'pii', 'bias'],
    };

    expect(splitEnkryptInputGuardrail(config)).toEqual({ blocking: config, logOnly: null });
  });

  it('makes only a log-only scan when every detector only logs', () => {
    const config: EnkryptGuardrailConfig = {
      status: 'ready',
      detectors: { pii: detectors.pii, bias: detectors.bias },
      blockingDetectors: [],
    };

    expect(splitEnkryptInputGuardrail(config)).toEqual({ blocking: null, logOnly: config });
  });

  it('keeps an invalid configuration blocking so it fails closed', () => {
    const config: EnkryptGuardrailConfig = { status: 'invalid' };

    expect(splitEnkryptInputGuardrail(config)).toEqual({ blocking: config, logOnly: null });
  });
});

describe('output guardrail settings', () => {
  it('are ignored, so a saved output guardrail never scans or changes the input guardrail', () => {
    const detectors = createEmptyEnkryptOutputDetectors();
    detectors.toxicity = { enabled: true, action: 'block' };

    expect(resolve({ enkrypt: { output_guardrail: { enabled: true, detectors } } })).toBeNull();
    expect(
      resolve({
        enkrypt: {
          input_guardrail: { enabled: true },
          output_guardrail: { enabled: true, detectors },
        },
      })
    ).toEqual(resolve({ enkrypt: { input_guardrail: { enabled: true } } }));
  });
});

describe('invalid guardrail settings reporting', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('reports an invalid input section once with its issue paths and never the invalid value', () => {
    const reportingOrganizationId = '00000000-0000-4000-8000-000000000005';
    const settings = {
      kilo_encrypt: true,
      enkrypt: { input_guardrail: { enabled: 'yes' } },
    } as unknown as OrganizationSettings;

    expect(resolveEnkryptInputGuardrail(reportingOrganizationId, settings)).toBeNull();
    expect(resolveEnkryptInputGuardrail(reportingOrganizationId, settings)).toBeNull();

    expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      '[enkrypt-guardrail] invalid organization settings; guardrail disabled',
      {
        level: 'error',
        tags: { source: 'enkrypt_guardrail_settings', guardrail: 'input' },
        extra: { organization_id: reportingOrganizationId, issues: ['enabled'] },
      }
    );
    expect(JSON.stringify(mockCaptureMessage.mock.calls)).not.toContain('yes');
  });

  it('reports nothing for an invalid output section, which is ignored', () => {
    expect(
      resolveEnkryptInputGuardrail('00000000-0000-4000-8000-000000000006', {
        kilo_encrypt: true,
        enkrypt: { output_guardrail: { enabled: 'yes' } },
      } as unknown as OrganizationSettings)
    ).toBeNull();

    expect(mockCaptureMessage).not.toHaveBeenCalled();
  });

  it('reports for a second organization while the window suppresses a repeat', () => {
    const firstOrganizationId = '00000000-0000-4000-8000-000000000007';
    const secondOrganizationId = '00000000-0000-4000-8000-000000000008';
    const settings = {
      kilo_encrypt: true,
      enkrypt: { input_guardrail: { enabled: 'yes' } },
    } as unknown as OrganizationSettings;

    expect(resolveEnkryptInputGuardrail(firstOrganizationId, settings)).toBeNull();
    expect(resolveEnkryptInputGuardrail(firstOrganizationId, settings)).toBeNull();
    expect(resolveEnkryptInputGuardrail(secondOrganizationId, settings)).toBeNull();

    expect(mockCaptureMessage).toHaveBeenCalledTimes(2);
    expect(mockCaptureMessage).toHaveBeenNthCalledWith(
      1,
      '[enkrypt-guardrail] invalid organization settings; guardrail disabled',
      {
        level: 'error',
        tags: { source: 'enkrypt_guardrail_settings', guardrail: 'input' },
        extra: { organization_id: firstOrganizationId, issues: ['enabled'] },
      }
    );
    expect(mockCaptureMessage).toHaveBeenNthCalledWith(
      2,
      '[enkrypt-guardrail] invalid organization settings; guardrail disabled',
      {
        level: 'error',
        tags: { source: 'enkrypt_guardrail_settings', guardrail: 'input' },
        extra: { organization_id: secondOrganizationId, issues: ['enabled'] },
      }
    );
  });

  it.each([
    ['no settings', undefined],
    ['no guardrail section', { kilo_encrypt: true, enkrypt: {} }],
    [
      'a disabled section',
      { kilo_encrypt: true, enkrypt: { input_guardrail: { enabled: false } } },
    ],
    [
      'no kilo_encrypt grant',
      { enkrypt: { input_guardrail: { enabled: 'yes' } } } as unknown as OrganizationSettings,
    ],
  ] satisfies [string, OrganizationSettings | undefined][])(
    'reports nothing for %s',
    (_name, settings) => {
      expect(
        resolveEnkryptInputGuardrail('00000000-0000-4000-8000-000000000009', settings)
      ).toBeNull();
      expect(mockCaptureMessage).not.toHaveBeenCalled();
    }
  );
});
