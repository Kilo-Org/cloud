import { afterEach, describe, expect, it, vi } from 'vitest';

import type * as ModelAccess from '@kilocode/app-shared/organizations/model-access';
import { i18n } from '@/i18n';

import { autoModelLabel, modelLabelFromCatalogue } from './auto-model-name';
import { stripModelPrefix } from './model-id';

describe('stripModelPrefix', () => {
  it('returns an empty string for missing input', () => {
    expect(stripModelPrefix(null)).toBe('');
    expect(stripModelPrefix(undefined)).toBe('');
    expect(stripModelPrefix('')).toBe('');
  });

  it('strips exactly one KiloClaw provider prefix', () => {
    expect(stripModelPrefix('kilocode/kilo-auto/balanced')).toBe('kilo-auto/balanced');
    expect(stripModelPrefix('kilocode/kilocode/model')).toBe('kilocode/model');
  });

  it('leaves other provider prefixes and bare ids unchanged', () => {
    expect(stripModelPrefix('kilo/kilo-auto/balanced')).toBe('kilo/kilo-auto/balanced');
    expect(stripModelPrefix('anthropic/claude-sonnet-4')).toBe('anthropic/claude-sonnet-4');
    expect(stripModelPrefix('kilo-auto/free')).toBe('kilo-auto/free');
  });

  it('strips the canonical shared prefix instead of a hardcoded literal', async () => {
    vi.resetModules();
    vi.doMock('@kilocode/app-shared/organizations/model-access', async importOriginal => {
      const actual = await importOriginal<typeof ModelAccess>();
      return { ...actual, KILOCLAW_KILO_PROVIDER_PREFIX: 'kiloclaw/' };
    });
    try {
      const { stripModelPrefix: freshStrip } = await import('./model-id');
      expect(freshStrip('kiloclaw/kilo-auto/balanced')).toBe('kilo-auto/balanced');
      expect(freshStrip('kilocode/kilo-auto/balanced')).toBe('kilocode/kilo-auto/balanced');
    } finally {
      vi.doUnmock('@kilocode/app-shared/organizations/model-access');
      vi.resetModules();
    }
  });
});

describe('autoModelLabel', () => {
  it('names a Kilo Auto model from the catalog, not the backend name', () => {
    expect(autoModelLabel('kilo-auto/efficient', 'Auto Efficient')).toBe(
      i18n.t('models.auto.efficient')
    );
  });

  it('resolves every Auto model the composer can show', () => {
    const ids = [
      'kilo-auto/frontier',
      'kilo-auto/balanced',
      'kilo-auto/efficient',
      'kilo-auto/small',
      'kilo-auto/free',
      'kilo-auto/org',
    ];
    for (const id of ids) {
      expect(autoModelLabel(id, 'backend name'), id).not.toBe('backend name');
    }
  });

  it('strips the provider model prefix before the lookup', () => {
    expect(autoModelLabel('kilocode/kilo-auto/balanced', 'Auto Balanced')).toBe(
      i18n.t('models.auto.balanced')
    );
  });

  it('keeps the catalog name for a model the catalog does not name', () => {
    expect(autoModelLabel('anthropic/claude-sonnet-4', 'Claude Sonnet 4')).toBe('Claude Sonnet 4');
  });

  it('resolves an Auto model label in an explicitly requested language', async () => {
    await i18n.loadLanguages('tr');

    expect(autoModelLabel('kilo-auto/efficient', 'Auto Efficient', 'tr')).toBe('Otomatik Verimli');
  });

  it.each(['constructor', '__proto__', 'toString'])('keeps the given name for the id %s', id => {
    expect(autoModelLabel(id, 'Given name')).toBe('Given name');
  });
});

describe('modelLabelFromCatalogue', () => {
  const catalogue = [
    { id: 'kilo-auto/efficient', name: 'Auto Efficient' },
    { id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4' },
  ];

  afterEach(async () => {
    await i18n.changeLanguage('en');
  });

  it('localizes an Auto model the catalogue carries', async () => {
    await i18n.changeLanguage('de');

    expect(modelLabelFromCatalogue(catalogue, 'kilo-auto/efficient')).toBe(
      i18n.t('models.auto.efficient')
    );
    expect(modelLabelFromCatalogue(catalogue, 'kilo-auto/efficient')).not.toBe('Auto Efficient');
  });

  it('localizes a stored Auto model the catalogue dropped', async () => {
    await i18n.changeLanguage('de');

    expect(modelLabelFromCatalogue(catalogue, 'kilo-auto/small', 'Auto Small')).toBe('Auto Klein');
  });

  it('names a third-party model from the catalogue entry', () => {
    expect(modelLabelFromCatalogue(catalogue, 'anthropic/claude-sonnet-4')).toBe('Claude Sonnet 4');
  });

  it('shows the readable reference, not the raw id, for a model the catalogue lacks', () => {
    expect(modelLabelFromCatalogue(catalogue, 'openai/gpt-5', 'GPT-5')).toBe('GPT-5');
    expect(modelLabelFromCatalogue(catalogue, 'openai/gpt-5')).toBe('gpt 5');
  });
});
