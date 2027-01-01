import { describe, expect, it } from 'vitest';

import {
  ANALYSIS_MODES,
  AUTO_DISMISS_CONFIDENCE_THRESHOLDS,
  AnalysisModeSchema,
  AutoDismissConfidenceThresholdSchema,
  canManageSecurityAgent,
  getSecurityAgentAuditUrl,
  getSecurityRepositoriesInScope,
  getSettingsBackGuardOptions,
  getSettingsDirtyState,
  isSecurityConfigPatchDirty,
  isValidDayCount,
  meetsAutoDismissConfidenceThreshold,
  parseDayCount,
  SlaDayCountSchema,
} from './settings';

describe('Security Agent helpers', () => {
  it('builds owner-aware web audit URLs', () => {
    expect(getSecurityAgentAuditUrl('https://app.kilo.ai/', 'personal')).toBe(
      'https://app.kilo.ai/security-agent/audit-report'
    );
    expect(getSecurityAgentAuditUrl('https://app.kilo.ai', 'org_123')).toBe(
      'https://app.kilo.ai/organizations/org_123/security-agent/audit-report'
    );
  });

  it('allows only personal, owner, admin, and billing manager policy changes', () => {
    expect(canManageSecurityAgent('personal', undefined)).toBe(true);
    expect(canManageSecurityAgent('org_123', 'owner')).toBe(true);
    expect(canManageSecurityAgent('org_123', 'admin')).toBe(true);
    expect(canManageSecurityAgent('org_123', 'billing_manager')).toBe(true);
    expect(canManageSecurityAgent('org_123', 'member')).toBe(false);
  });

  it('compares scalar and repository-array patches', () => {
    const config = {
      analysisMode: 'auto',
      selectedRepositoryIds: [1, 2],
    };
    expect(isSecurityConfigPatchDirty(config, { analysisMode: 'auto' })).toBe(false);
    expect(isSecurityConfigPatchDirty(config, { analysisMode: 'deep' })).toBe(true);
    expect(isSecurityConfigPatchDirty(config, { selectedRepositoryIds: [1, 2] })).toBe(false);
    expect(isSecurityConfigPatchDirty(config, { selectedRepositoryIds: [2, 1] })).toBe(false);
    expect(isSecurityConfigPatchDirty(config, { selectedRepositoryIds: [1, 3] })).toBe(true);
  });

  it('treats identical array references as clean without reading elements', () => {
    const values = Array.from({ length: 200 }, (_, index) => index);
    let elementReads = 0;
    const tracked = new Proxy(values, {
      get(target, property, receiver) {
        if (typeof property === 'string' && /^\d+$/.test(property)) {
          elementReads++;
        }
        return Reflect.get(target, property, receiver);
      },
    });
    const config = { selectedRepositoryIds: tracked };

    expect(isSecurityConfigPatchDirty(config, config)).toBe(false);
    expect(elementReads).toBe(0);
  });

  it('compares distinct equal-length arrays in linear element reads', () => {
    const currentValues = Array.from({ length: 200 }, (_, index) => index);
    let elementReads = 0;
    const current = new Proxy(currentValues, {
      get(target, property, receiver) {
        if (typeof property === 'string' && /^\d+$/.test(property)) {
          elementReads++;
        }
        return Reflect.get(target, property, receiver);
      },
    });

    expect(
      isSecurityConfigPatchDirty(
        { selectedRepositoryIds: current },
        { selectedRepositoryIds: [...currentValues].reverse() }
      )
    ).toBe(false);
    expect(elementReads).toBeLessThanOrEqual(currentValues.length);
  });

  it('short-circuits empty and differently sized arrays without reading elements', () => {
    let elementReads = 0;
    const track = (values: number[]) =>
      new Proxy(values, {
        get(target, property, receiver) {
          if (typeof property === 'string' && /^\d+$/.test(property)) {
            elementReads++;
          }
          return Reflect.get(target, property, receiver);
        },
      });

    expect(
      isSecurityConfigPatchDirty(
        { selectedRepositoryIds: track([]) },
        { selectedRepositoryIds: track([]) }
      )
    ).toBe(false);
    expect(
      isSecurityConfigPatchDirty(
        { selectedRepositoryIds: track([1, 2]) },
        { selectedRepositoryIds: track([1]) }
      )
    ).toBe(true);
    expect(elementReads).toBe(0);
  });

  it('preserves SameValueZero and scalar comparisons', () => {
    expect(
      isSecurityConfigPatchDirty(
        { selectedRepositoryIds: [Number.NaN, 1] },
        { selectedRepositoryIds: [1, Number.NaN] }
      )
    ).toBe(false);
    expect(
      isSecurityConfigPatchDirty({ analysisMode: Number.NaN }, { analysisMode: Number.NaN })
    ).toBe(false);
    expect(isSecurityConfigPatchDirty({ analysisMode: 'auto' }, { analysisMode: 'deep' })).toBe(
      true
    );
  });

  it('limits repository choices to configured Security Agent scope', () => {
    const repositories = [
      { id: 1, fullName: 'kilo/one' },
      { id: 2, fullName: 'kilo/two' },
    ];
    expect(
      getSecurityRepositoriesInScope(repositories, {
        repositorySelectionMode: 'selected',
        selectedRepositoryIds: [2],
      })
    ).toEqual([{ id: 2, fullName: 'kilo/two' }]);
    expect(
      getSecurityRepositoriesInScope(repositories, {
        repositorySelectionMode: 'all',
        selectedRepositoryIds: [],
      })
    ).toEqual(repositories);
  });
});

describe('getSettingsDirtyState', () => {
  const config = {
    selectedRepositoryIds: [1, 2],
    slaCriticalDays: 15,
  };

  it('is clean when the patch matches the loaded config', () => {
    expect(getSettingsDirtyState(config, { selectedRepositoryIds: [1, 2] }, true)).toBe('clean');
  });

  it('is clean when selected repositories have the same members in a different order', () => {
    expect(getSettingsDirtyState(config, { selectedRepositoryIds: [2, 1] }, true)).toBe('clean');
  });

  it('is dirty-invalid when an SLA edit is numerically invalid', () => {
    expect(getSettingsDirtyState(config, { slaCriticalDays: 0 }, false)).toBe('dirty-invalid');
  });

  it('is dirty-valid when a change is valid', () => {
    expect(getSettingsDirtyState(config, { slaCriticalDays: 20 }, true)).toBe('dirty-valid');
  });

  it('is clean when the patch is empty', () => {
    expect(getSettingsDirtyState(config, {}, true)).toBe('clean');
  });
});

describe('getSettingsBackGuardOptions', () => {
  it('offers no options when clean, so back navigates immediately', () => {
    expect(getSettingsBackGuardOptions('clean')).toEqual([]);
  });

  it('omits save when dirty-invalid — there is nothing valid to persist', () => {
    expect(getSettingsBackGuardOptions('dirty-invalid')).toEqual(['discard', 'keep-editing']);
  });

  it('offers save, discard, and keep-editing when dirty-valid', () => {
    expect(getSettingsBackGuardOptions('dirty-valid')).toEqual(['save', 'discard', 'keep-editing']);
  });
});

describe('canonical security agent enums', () => {
  it('derives auto-dismiss confidence thresholds schema from the canonical tuple', () => {
    expect(AUTO_DISMISS_CONFIDENCE_THRESHOLDS).toEqual(['high', 'medium', 'low']);
    expect(AutoDismissConfidenceThresholdSchema.options).toEqual([
      ...AUTO_DISMISS_CONFIDENCE_THRESHOLDS,
    ]);
    for (const threshold of AUTO_DISMISS_CONFIDENCE_THRESHOLDS) {
      expect(AutoDismissConfidenceThresholdSchema.parse(threshold)).toBe(threshold);
    }
    expect(AutoDismissConfidenceThresholdSchema.safeParse('other').success).toBe(false);
  });

  it('applies the shared auto-dismiss confidence threshold policy', () => {
    expect(meetsAutoDismissConfidenceThreshold('high', 'high')).toBe(true);
    expect(meetsAutoDismissConfidenceThreshold('high', 'medium')).toBe(false);
    expect(meetsAutoDismissConfidenceThreshold('medium', 'medium')).toBe(true);
    expect(meetsAutoDismissConfidenceThreshold('medium', 'low')).toBe(false);
    expect(meetsAutoDismissConfidenceThreshold('low', 'low')).toBe(true);
    expect(meetsAutoDismissConfidenceThreshold('unknown' as never, 'high')).toBe(false);
  });
});

describe('parseDayCount', () => {
  it('parses a plain integer string', () => {
    expect(parseDayCount('30')).toBe(30);
  });

  it('parses keypad digit systems to the same integers as ASCII', () => {
    // Arabic-Indic U+0660-0669, Persian U+06F0-06F9, Devanagari U+0966-096F,
    // fullwidth U+FF10-FF19.
    expect(parseDayCount('٣٢')).toBe(32);
    expect(parseDayCount('۳۶۵')).toBe(365);
    expect(parseDayCount('१२')).toBe(12);
    expect(parseDayCount('１２')).toBe(12);
    expect(parseDayCount(' ٣ ')).toBe(3);
  });

  it('rejects non-digit input', () => {
    expect(Number.isNaN(parseDayCount('abc'))).toBe(true);
  });

  it('rejects mixed digit-script and letter input', () => {
    expect(Number.isNaN(parseDayCount('١a'))).toBe(true);
    expect(Number.isNaN(parseDayCount('١.5'))).toBe(true);
  });

  it('rejects empty input', () => {
    expect(Number.isNaN(parseDayCount(''))).toBe(true);
  });

  it('rejects decimal input', () => {
    expect(Number.isNaN(parseDayCount('1.5'))).toBe(true);
  });
});

describe('isValidDayCount', () => {
  it('accepts the 1-365 boundary values', () => {
    expect(isValidDayCount(1)).toBe(true);
    expect(isValidDayCount(365)).toBe(true);
  });

  it('rejects values outside 1-365', () => {
    expect(isValidDayCount(0)).toBe(false);
    expect(isValidDayCount(366)).toBe(false);
  });

  it('rejects NaN', () => {
    expect(isValidDayCount(Number.NaN)).toBe(false);
  });

  it('shares the same 1-365 bounds with SlaDayCountSchema', () => {
    expect(SlaDayCountSchema.safeParse(1).success).toBe(true);
    expect(SlaDayCountSchema.safeParse(365).success).toBe(true);
    expect(SlaDayCountSchema.safeParse(0).success).toBe(false);
    expect(SlaDayCountSchema.safeParse(366).success).toBe(false);
    expect(SlaDayCountSchema.safeParse(1.5).success).toBe(false);
  });
});

describe('canonical analysis modes', () => {
  it('keeps the ordered analysis mode tuple', () => {
    expect(ANALYSIS_MODES).toEqual(['auto', 'shallow', 'deep']);
  });

  it('derives the schema options from ANALYSIS_MODES', () => {
    expect(AnalysisModeSchema.options).toEqual([...ANALYSIS_MODES]);

    for (const mode of ANALYSIS_MODES) {
      expect(AnalysisModeSchema.parse(mode)).toBe(mode);
    }
    expect(AnalysisModeSchema.safeParse('extended').success).toBe(false);
  });
});

// Proves the notification screen's SLA warning lead time and the SLA
// screen's four day fields can never reach the backend when the typed text
// isn't a valid 1-365 whole number — dirty-invalid omits "Save" from the
// back-guard alert (see getSettingsBackGuardOptions above) and each
// screen's own Save button gate, so this is the one place both properties
// have to hold together.
describe('invalid day/lead-time input can never classify as dirty-valid', () => {
  type SlaConfig = {
    slaNotificationWarningDays: number;
    slaCriticalDays: number;
    slaHighDays: number;
    slaMediumDays: number;
    slaLowDays: number;
  };

  const config: Partial<SlaConfig> = {
    slaNotificationWarningDays: 7,
    slaCriticalDays: 15,
    slaHighDays: 10,
    slaMediumDays: 5,
    slaLowDays: 2,
  };

  const cases: { field: keyof SlaConfig; raw: string }[] = [
    { field: 'slaNotificationWarningDays', raw: '' },
    { field: 'slaCriticalDays', raw: '0' },
    { field: 'slaHighDays', raw: '400' },
    { field: 'slaMediumDays', raw: 'abc' },
    { field: 'slaLowDays', raw: '1.5' },
  ];

  it.each(cases)('$field = "$raw" forces dirty-invalid, never dirty-valid', ({ field, raw }) => {
    const parsed = parseDayCount(raw);
    const valid = isValidDayCount(parsed);
    expect(valid).toBe(false);
    const patch: Partial<SlaConfig> = { [field]: parsed };
    expect(getSettingsDirtyState(config, patch, valid)).toBe('dirty-invalid');
  });
});
