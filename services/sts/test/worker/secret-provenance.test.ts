import { describe, expect, it } from 'vitest';
import {
  BUNDLE_DELIVERED_EVENT_TYPE,
  bundleDeliveredEvent,
  bundleDeliveredSource,
} from '../../src/audit/events';
import { projectBundleDeliveredAttributes } from '../../src/audit/log';
import { deleteGateApl } from '../../src/secret-crud/axiom';
import {
  NON_OWN_SECRET_SOURCES,
  SECRET_SOURCES,
  SHARED_REF_SOURCE_PREFIX,
  SecretSourceSchema,
  UNKNOWN_SECRET_SOURCE,
  formatSharedReferenceSource,
  isNonOwnSecretSource,
  parseSharedReferenceSource,
} from '../../src/types';

describe('secret provenance single source of truth', () => {
  it('keeps the wire vocabulary and non-own classification stable', () => {
    expect(SECRET_SOURCES).toEqual(['own', 'shared', 'group']);
    expect(SecretSourceSchema.options).toEqual(['own', 'shared', 'group']);
    expect(SecretSourceSchema.safeParse('unknown').success).toBe(false);
    expect(UNKNOWN_SECRET_SOURCE).toBe('unknown');
    expect(NON_OWN_SECRET_SOURCES).toEqual(['shared', 'group']);
    expect(isNonOwnSecretSource('shared')).toBe(true);
    expect(isNonOwnSecretSource('group')).toBe(true);
    expect(isNonOwnSecretSource('own')).toBe(false);
    expect(isNonOwnSecretSource('unknown')).toBe(false);
    expect(isNonOwnSecretSource(undefined)).toBe(false);
  });

  it('encodes and decodes shared reference sources with empty-target and non-reference parity', () => {
    expect(SHARED_REF_SOURCE_PREFIX).toBe('ref:/shared/');
    expect(formatSharedReferenceSource('TARGET')).toBe('ref:/shared/TARGET');
    expect(parseSharedReferenceSource('ref:/shared/TARGET')).toBe('TARGET');
    expect(parseSharedReferenceSource('ref:/shared/')).toBe('');
    expect(parseSharedReferenceSource('own')).toBeUndefined();
    expect(parseSharedReferenceSource('ref:/other/TARGET')).toBeUndefined();
    for (const source of SECRET_SOURCES) {
      expect(parseSharedReferenceSource(source)).toBeUndefined();
    }
  });

  it('derives delivery audit sources from the canonical vocabulary', () => {
    expect(bundleDeliveredSource({ source: 'own' })).toBe('own');
    expect(bundleDeliveredSource({ source: 'shared' })).toBe('shared');
    expect(bundleDeliveredSource({ source: 'group' })).toBe('group');
    expect(bundleDeliveredSource({})).toBe(UNKNOWN_SECRET_SOURCE);
    expect(bundleDeliveredSource({ source: 'own', sharedTarget: 'TARGET' })).toBe(
      formatSharedReferenceSource('TARGET')
    );

    const event = bundleDeliveredEvent({
      environment: 'production',
      workload: 'fly-app',
      etag: 'etag-1',
      stale: false,
      secrets: [
        { name: 'OWN', version: 1, source: 'own' },
        { name: 'SHARED', version: 1, source: 'shared' },
        { name: 'GROUP', version: 1, source: 'group' },
        { name: 'UNKNOWN', version: 1 },
        { name: 'ALIAS', version: 1, source: 'own', sharedTarget: 'TARGET' },
      ],
      missing: [],
      run: null,
    });
    expect(event.type).toBe(BUNDLE_DELIVERED_EVENT_TYPE);
    expect(event.data?.attributes?.sources).toEqual([
      'own',
      'shared',
      'group',
      'unknown',
      'ref:/shared/TARGET',
    ]);
  });

  it('projects own-folder flags from classified sources and fail-closed fallbacks', () => {
    const projected = projectBundleDeliveredAttributes({
      secrets: ['OWN:1', 'SHARED:1', 'GROUP:1', 'UNKNOWN:1', 'ALIAS:1', 'EXTRA_REF:0', 'MISSING:1'],
      sources: ['own', 'shared', 'group', 'unknown', 'ref:/shared/TARGET', 'ref:/shared/EXTRA_REF'],
    });
    expect(new Map(projected.map(row => [row.key, row.ownFolder]))).toEqual(
      new Map([
        ['OWN', 1],
        ['SHARED', 0],
        ['GROUP', 0],
        ['UNKNOWN', 1],
        ['ALIAS', 1],
        ['MISSING', 1],
        ['TARGET', 0],
        ['EXTRA_REF', 1],
      ])
    );
    expect(projected).toHaveLength(8);
    expect(() =>
      projectBundleDeliveredAttributes({ secrets: [], sources: [SHARED_REF_SOURCE_PREFIX] })
    ).toThrow('malformed bundle.delivered audit attributes');
  });

  it('builds delete-gate APL from the canonical exclusions and reference encoding', () => {
    const own = deleteGateApl('/workloads/fly-app', 'POSTGRES_URL', 'production', null, 'fly-app');
    for (const source of NON_OWN_SECRET_SOURCES) {
      expect(own).toContain(`src != '${source}'`);
    }
    expect(own).not.toContain(`src != 'own'`);
    expect(own).not.toContain(`src != '${UNKNOWN_SECRET_SOURCE}'`);

    const shared = deleteGateApl('/shared', 'POSTGRES_URL', 'production');
    expect(shared).toContain(`tostring(named) == '${formatSharedReferenceSource('POSTGRES_URL')}'`);
    expect(shared).toContain(`'ref:/shared/POSTGRES_URL'`);
    expect(shared).not.toContain(`src != `);
  });
});
