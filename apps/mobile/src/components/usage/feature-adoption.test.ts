import { type TFunction } from 'i18next';
import { describe, expect, it } from 'vitest';

import {
  computeFeatureAdoptionProgress,
  featureAdoptionHref,
  featureAdoptionRowCopy,
} from './feature-adoption';

const ORG = 'org 1/a';

describe('computeFeatureAdoptionProgress', () => {
  it('returns an all-zero progress for an empty checklist', () => {
    expect(computeFeatureAdoptionProgress([])).toEqual({
      adoptedCount: 0,
      totalCount: 0,
      percent: 0,
    });
  });

  it('counts adopted rows and rounds the share', () => {
    expect(
      computeFeatureAdoptionProgress([
        { adopted: true },
        { adopted: false },
        { adopted: true },
        { adopted: false },
        { adopted: false },
      ])
    ).toEqual({ adoptedCount: 2, totalCount: 5, percent: 40 });
    expect(
      computeFeatureAdoptionProgress([{ adopted: true }, { adopted: true }, { adopted: false }])
    ).toEqual({ adoptedCount: 2, totalCount: 3, percent: 67 });
  });

  it('reaches one hundred percent when every row is adopted', () => {
    expect(computeFeatureAdoptionProgress([{ adopted: true }, { adopted: true }])).toEqual({
      adoptedCount: 2,
      totalCount: 2,
      percent: 100,
    });
  });
});

const t = ((key: string) => key) as unknown as TFunction;

describe('featureAdoptionRowCopy', () => {
  it('uses the state-specific status and action keys for each item', () => {
    expect(featureAdoptionRowCopy(t, { key: 'source-control-integration', adopted: true })).toEqual(
      {
        title: 'usage.featureAdoption.items.sourceControl.title',
        description: 'usage.featureAdoption.items.sourceControl.description',
        status: 'common.connected',
        action: 'usage.featureAdoption.actions.manageIntegrations',
      }
    );
    expect(
      featureAdoptionRowCopy(t, { key: 'source-control-integration', adopted: false })
    ).toEqual({
      title: 'usage.featureAdoption.items.sourceControl.title',
      description: 'usage.featureAdoption.items.sourceControl.description',
      status: 'common.notConnected',
      action: 'usage.featureAdoption.actions.connectSourceControl',
    });
    expect(featureAdoptionRowCopy(t, { key: 'cloud-agent-used', adopted: true })).toEqual({
      title: 'agentChat.instancePicker.cloudAgent',
      description: 'usage.featureAdoption.items.cloudAgent.description',
      status: 'usage.featureAdoption.status.used',
      action: 'usage.featureAdoption.actions.viewCloudAgent',
    });
    expect(featureAdoptionRowCopy(t, { key: 'cloud-agent-used', adopted: false })).toEqual({
      title: 'agentChat.instancePicker.cloudAgent',
      description: 'usage.featureAdoption.items.cloudAgent.description',
      status: 'usage.featureAdoption.status.notUsed',
      action: 'usage.featureAdoption.actions.startCloudAgent',
    });
  });

  it('gives every item its own title and description keys', () => {
    const keys = [
      'source-control-integration',
      'code-reviewer',
      'security-agent',
      'team-integration',
      'cloud-agent-used',
    ] as const;
    const copies = keys.map(key => featureAdoptionRowCopy(t, { key, adopted: false }));
    expect(new Set(copies.map(copy => copy.title)).size).toBe(keys.length);
    expect(new Set(copies.map(copy => copy.description)).size).toBe(keys.length);
  });
});

describe('featureAdoptionHref', () => {
  it('maps integration features to the encoded integrations destination', () => {
    expect(featureAdoptionHref('source-control-integration', ORG)).toBe(
      '/(app)/(tabs)/(3_profile)/integrations?org=org%201%2Fa'
    );
    expect(featureAdoptionHref('team-integration', ORG)).toBe(
      '/(app)/(tabs)/(3_profile)/integrations?org=org%201%2Fa'
    );
  });

  it('maps code reviewer to the encoded organization scope', () => {
    expect(featureAdoptionHref('code-reviewer', ORG)).toBe('/(app)/code-reviewer/org%201%2Fa');
  });

  it('maps security agent to the encoded organization settings', () => {
    expect(featureAdoptionHref('security-agent', ORG)).toBe(
      '/(app)/security-agent/org%201%2Fa/settings'
    );
  });

  it('maps cloud agent to a new organization session', () => {
    expect(featureAdoptionHref('cloud-agent-used', ORG)).toBe(
      '/(app)/agent-chat/new?organizationId=org%201%2Fa'
    );
  });
});
