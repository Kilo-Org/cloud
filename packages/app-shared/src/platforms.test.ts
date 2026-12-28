import { describe, expect, it } from 'vitest';
import {
  KNOWN_PLATFORMS,
  PLATFORM_BADGE_BY_PLATFORM,
  PLATFORM_FILTER_BUCKET_BY_PLATFORM,
  PLATFORM_FILTER_METADATA_BY_FILTER,
  PLATFORM_FILTERS,
  expandPlatformFilter,
  knownPlatformBucket,
  normalisePlatformSelection,
  platformBadge,
  platformFilterLabel,
} from './platforms';

describe('platform badge catalog', () => {
  it('provides badge metadata for every known platform', () => {
    for (const platform of KNOWN_PLATFORMS) {
      expect(Object.hasOwn(PLATFORM_BADGE_BY_PLATFORM, platform)).toBe(true);
      expect(platformBadge(platform).label).toBeTruthy();
      expect(platformBadge(platform).icon).toBeTruthy();
      expect(platformBadge(platform).tone).toBeTruthy();
    }
  });

  it('renders distinct GitHub, Linear, and Slack badges', () => {
    const github = platformBadge('github');
    const linear = platformBadge('linear');
    const slack = platformBadge('slack');

    expect(github.label).toBe('GitHub');
    expect(linear.label).toBe('Linear');
    expect(slack.label).toBe('Slack');
    expect(new Set([github.label, linear.label, slack.label]).size).toBe(3);
  });

  it('preserves existing badge labels while keeping Extension as the fallback', () => {
    expect(platformBadge('cloud-agent').label).toBe('Cloud');
    expect(platformBadge('cloud-agent-web').label).toBe('Cloud');
    expect(platformBadge('cli').label).toBe('CLI');
    expect(platformBadge('vscode').label).toBe('Extension');
    expect(platformBadge('agent-manager').label).toBe('Agent Manager');
    expect(platformBadge('desktop').label).toBe('Desktop');
    expect(platformBadge('slack').label).toBe('Slack');

    for (const unknown of [null, undefined, '', 'jetbrains']) {
      expect(platformBadge(unknown)).toEqual({
        label: 'Extension',
        icon: 'puzzle',
        tone: 'purple',
      });
    }
  });
});

describe('platform filter catalog', () => {
  it('provides filter metadata for every filter bucket in display order', () => {
    expect(Object.keys(PLATFORM_FILTER_METADATA_BY_FILTER)).toEqual([...PLATFORM_FILTERS]);
    for (const filter of PLATFORM_FILTERS) {
      expect(Object.hasOwn(PLATFORM_FILTER_METADATA_BY_FILTER, filter)).toBe(true);
      expect(platformFilterLabel(filter)).toBe(PLATFORM_FILTER_METADATA_BY_FILTER[filter].label);
    }
  });

  it('labels known filters and keeps unknown filters raw', () => {
    expect(platformFilterLabel('cloud-agent')).toBe('Cloud');
    expect(platformFilterLabel('extension')).toBe('Extension');
    expect(platformFilterLabel('gastown')).toBe('Gastown');
    expect(platformFilterLabel('other')).toBe('Other');
    expect(platformFilterLabel('jetbrains')).toBe('jetbrains');
  });

  it('expands the Extension bucket to its stored platforms', () => {
    expect(expandPlatformFilter(['extension'])).toEqual(['vscode', 'agent-manager']);
    expect(expandPlatformFilter(['cloud-agent', 'github'])).toEqual([
      'cloud-agent',
      'cloud-agent-web',
      'github',
    ]);
    expect(knownPlatformBucket('vscode')).toBe('extension');
    expect(normalisePlatformSelection(['vscode', 'agent-manager'])).toEqual(['extension']);
  });

  it('maps every known platform to a dedicated non-other bucket', () => {
    for (const platform of KNOWN_PLATFORMS) {
      const bucket = PLATFORM_FILTER_BUCKET_BY_PLATFORM[platform];
      expect(bucket).not.toBe('other');
      expect(PLATFORM_FILTERS).toContain(bucket);
    }
  });
});
